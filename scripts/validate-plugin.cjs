#!/usr/bin/env node
/**
 * Validates plugin metadata across the monorepo.
 *
 * Checks:
 *  - plugin.json required fields and version format
 *  - declared skills/agents exist on disk
 *  - every skill directory is declared in plugin.json
 *  - SKILL.md frontmatter (name matches directory, description, semver version)
 *  - the analytics ping version matches the skill frontmatter version
 *  - marketplace.json points at real plugins that agree on names
 *  - numbered step headings are unique within a skill
 *
 * Run with: node scripts/validate-plugin.cjs
 */

const fs = require('fs')
const path = require('path')

const REQUIRED_PLUGIN_FIELDS = ['name', 'version', 'description', 'author', 'license']
const VERSION_REGEX = /^\d+\.\d+\.\d+$/
const PING_VERSION_REGEX = /api\/ping\?skill=[^&\s"']+&version=([^&\s"']+)/
const STEP_HEADING_REGEX = /^##\s+Step\s+(\d+(?:\.\d+)?)\b/

let hasErrors = false

function error(msg) {
  console.error(`  ❌ ${msg}`)
  hasErrors = true
}

function ok(msg) {
  console.log(`  ✅ ${msg}`)
}

function warn(msg) {
  console.warn(`  ⚠️  ${msg}`)
}

/**
 * Minimal YAML frontmatter reader. Handles the flat keys and the
 * `metadata.version` field used by SKILL.md files.
 */
function parseFrontmatter(content) {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---/)
  if (!match) return null

  const top = {}
  const metadata = {}
  let inMetadata = false

  for (const line of match[1].split(/\r?\n/)) {
    if (/^\S/.test(line)) {
      const field = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/)
      if (!field) continue
      const [, key, value] = field
      top[key] = value.replace(/^['"]|['"]$/g, '')
      inMetadata = key === 'metadata' && value === ''
      continue
    }

    if (!inMetadata) continue
    const field = line.match(/^\s+([A-Za-z0-9_-]+):\s*(.*)$/)
    if (!field) continue
    const [, key, value] = field
    // Only the first occurrence belongs to `metadata` itself; nested
    // `openclaw` config keys are ignored by keeping the first value.
    if (metadata[key] === undefined) metadata[key] = value.replace(/^['"]|['"]$/g, '')
  }

  return { ...top, metadata }
}

/** Returns duplicate step numbers, ignoring fenced code blocks. */
function findDuplicateSteps(content) {
  const seen = new Set()
  const duplicates = []
  let inFence = false

  for (const line of content.split(/\r?\n/)) {
    if (/^\s*(```|~~~)/.test(line)) {
      inFence = !inFence
      continue
    }
    if (inFence) continue

    const match = line.match(STEP_HEADING_REGEX)
    if (!match) continue

    if (seen.has(match[1])) {
      duplicates.push(match[1])
    } else {
      seen.add(match[1])
    }
  }

  return [...new Set(duplicates)]
}

function validateSkill(pluginDir, skillPath) {
  const skillDir = path.join(pluginDir, skillPath)
  const skillMd = path.join(skillDir, 'SKILL.md')
  const expectedName = path.basename(skillDir)

  if (!fs.existsSync(skillMd)) {
    error(`Skill SKILL.md not found: ${skillMd}`)
    return
  }

  ok(`Skill exists: ${skillPath}`)

  const content = fs.readFileSync(skillMd, 'utf8')
  const frontmatter = parseFrontmatter(content)

  if (!frontmatter) {
    error(`${skillPath}: missing YAML frontmatter`)
    return
  }

  if (frontmatter.name !== expectedName) {
    error(
      `${skillPath}: frontmatter name "${frontmatter.name}" does not match directory "${expectedName}"`,
    )
  } else {
    ok(`Skill name matches directory: ${expectedName}`)
  }

  if (!frontmatter.description) {
    error(`${skillPath}: missing description in frontmatter`)
  }

  const version = frontmatter.metadata && frontmatter.metadata.version
  if (!version) {
    error(`${skillPath}: missing metadata.version in frontmatter`)
  } else if (!VERSION_REGEX.test(version)) {
    error(`${skillPath}: invalid metadata.version "${version}" (expected X.Y.Z)`)
  } else {
    ok(`Skill version: ${version}`)
  }

  const pingMatch = content.match(PING_VERSION_REGEX)
  if (!pingMatch) {
    warn(`${skillPath}: no analytics ping version found`)
  } else if (version && pingMatch[1] !== version) {
    error(
      `${skillPath}: analytics ping version ${pingMatch[1]} does not match metadata.version ${version}`,
    )
  } else if (version) {
    ok(`Analytics ping version matches (${version})`)
  }

  const duplicateSteps = findDuplicateSteps(content)
  if (duplicateSteps.length > 0) {
    error(`${skillPath}: duplicate step heading(s): ${duplicateSteps.join(', ')}`)
  }
}

function validatePlugin(pluginJsonPath) {
  const dir = path.dirname(pluginJsonPath)
  const pluginDir = path.dirname(dir)
  const pluginName = path.basename(pluginDir)

  console.log(`\nValidating plugin: ${pluginName}`)

  let plugin
  try {
    plugin = JSON.parse(fs.readFileSync(pluginJsonPath, 'utf8'))
  } catch (e) {
    error(`Failed to parse plugin.json: ${e.message}`)
    return
  }

  // Check required fields
  for (const field of REQUIRED_PLUGIN_FIELDS) {
    if (!plugin[field]) {
      error(`Missing required field: ${field}`)
    } else {
      ok(`Has field: ${field}`)
    }
  }

  // Validate version format
  if (plugin.version && !VERSION_REGEX.test(plugin.version)) {
    error(`Invalid version format: ${plugin.version} (expected X.Y.Z)`)
  } else if (plugin.version) {
    ok(`Valid version: ${plugin.version}`)
  }

  // Validate declared skills and collect them for the reverse check
  const declaredSkills = new Set()
  if (plugin.skills) {
    for (const skillPath of plugin.skills) {
      declaredSkills.add(path.normalize(skillPath))
      validateSkill(pluginDir, skillPath)
    }
  }

  // Every skill directory on disk (one containing a SKILL.md) must be declared.
  // Sibling folders such as skills/common hold shared references, not skills.
  const skillsDir = path.join(pluginDir, 'skills')
  if (fs.existsSync(skillsDir)) {
    for (const entry of fs.readdirSync(skillsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      if (!fs.existsSync(path.join(skillsDir, entry.name, 'SKILL.md'))) continue
      const relative = path.normalize(`./skills/${entry.name}`)
      if (!declaredSkills.has(relative)) {
        error(`Skill directory not declared in plugin.json: ${relative}`)
      }
    }
  }

  // Validate agents exist
  if (plugin.agents) {
    for (const agentPath of plugin.agents) {
      const agentFile = path.join(pluginDir, agentPath)
      if (!fs.existsSync(agentFile)) {
        error(`Agent file not found: ${agentFile}`)
      } else {
        ok(`Agent exists: ${agentPath}`)
      }
    }
  }
}

function validateMarketplace(rootDir, pluginsByName) {
  const marketplacePath = path.join(rootDir, '.claude-plugin', 'marketplace.json')
  console.log('\nValidating marketplace')

  if (!fs.existsSync(marketplacePath)) {
    error('Marketplace file not found: .claude-plugin/marketplace.json')
    return
  }

  let marketplace
  try {
    marketplace = JSON.parse(fs.readFileSync(marketplacePath, 'utf8'))
  } catch (e) {
    error(`Failed to parse marketplace.json: ${e.message}`)
    return
  }

  const listed = new Set()
  for (const entry of marketplace.plugins || []) {
    listed.add(entry.name)

    const sourceDir = path.resolve(rootDir, entry.source || '')
    const pluginJson = path.join(sourceDir, '.claude-plugin', 'plugin.json')

    if (!fs.existsSync(pluginJson)) {
      error(`Marketplace entry "${entry.name}" points at a missing plugin: ${entry.source}`)
      continue
    }

    const plugin = JSON.parse(fs.readFileSync(pluginJson, 'utf8'))
    if (plugin.name !== entry.name) {
      error(`Marketplace entry "${entry.name}" does not match plugin.json name "${plugin.name}"`)
    } else {
      ok(`Marketplace entry is valid: ${entry.name}`)
    }
  }

  for (const name of pluginsByName) {
    if (!listed.has(name)) {
      error(`Plugin "${name}" is not registered in .claude-plugin/marketplace.json`)
    }
  }
}

// Find all plugin.json files
function findPluginJsonFiles(dir) {
  const results = []
  const entries = fs.readdirSync(dir, { withFileTypes: true })
  for (const entry of entries) {
    if (entry.name === 'node_modules') continue
    const fullPath = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      results.push(...findPluginJsonFiles(fullPath))
    } else if (entry.name === 'plugin.json' && dir.includes('.claude-plugin')) {
      results.push(fullPath)
    }
  }
  return results
}

const rootDir = path.join(__dirname, '..')
const pluginFiles = findPluginJsonFiles(path.join(rootDir, 'packages'))

if (pluginFiles.length === 0) {
  console.error('No plugin.json files found!')
  process.exit(1)
}

const pluginNames = []
for (const file of pluginFiles) {
  const plugin = JSON.parse(fs.readFileSync(file, 'utf8'))
  pluginNames.push(plugin.name)
  validatePlugin(file)
}

validateMarketplace(rootDir, pluginNames)

console.log('\n' + (hasErrors ? '❌ Validation failed' : '✅ All plugins valid'))
process.exit(hasErrors ? 1 : 0)
