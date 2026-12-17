#!/usr/bin/env node
// The README `buildcontainer` lines of livingdocs/node, server-base and editor-base are the
// list of images and their tags. `release` bumps them for new node releases, `plan` lists what
// is missing on Docker Hub, `changed` lists the images of any README line a branch changes.
import {execFileSync} from 'node:child_process'
import {readFileSync, writeFileSync} from 'node:fs'
import {fileURLToPath} from 'node:url'
import path from 'node:path'

const root = process.env.REPO_ROOT || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const read = (file) => readFileSync(path.join(root, file), 'utf8')
const write = (file, content) => writeFileSync(path.join(root, file), content)
const log = (...args) => console.error(...args)
const REPOS = ['node', 'server-base', 'editor-base']
const PLATFORMS = ['amd64', 'arm64']
const RUNNERS = {amd64: ['self-hosted', 'x64'], arm64: ['self-hosted-arm64']}
// Compiling V8 takes about 1.5 GB per job, the runners have 6 and 4 GB.
const MAKE_JOBS = {amd64: 4, arm64: 2}

async function getJson (url) {
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(url)
    if (res.status === 404) return null
    if (res.ok) return res.json()
    if (attempt === 3) throw new Error(`${url} returned HTTP ${res.status}`)
    await new Promise((resolve) => setTimeout(resolve, attempt * 5000))
  }
}

const hubTag = (repo, tag) => getJson(`https://hub.docker.com/v2/repositories/${repo}/tags/${tag}`)

async function hubTags (repo, prefix) {
  const names = []
  let url = `https://hub.docker.com/v2/repositories/${repo}/tags?page_size=100&name=${prefix}`
  while (url) {
    const page = await getJson(url)
    names.push(...(page?.results || []).map((t) => t.name))
    url = page?.next
  }
  return names
}

async function missingPlatforms (image) {
  const [name, tag = 'latest'] = image.split(':')
  const res = await hubTag(name.includes('/') ? name : `library/${name}`, tag)
  const have = new Set((res?.images || []).filter((i) => i.os === 'linux').map((i) => i.architecture))
  return PLATFORMS.filter((p) => !have.has(p))
}

function parseCounter (tag) {
  const m = /^(\d+)\.(\d+)(-[a-z]+)?$/.exec(tag)
  return m && {major: m[1], counter: Number(m[2]), suffix: m[3] || ''}
}

function buildLines () {
  const builds = []
  for (const line of read('README.md').split('\n')) {
    const args = line.trim().split(/\s+/)
    if (args.shift() !== 'buildcontainer') continue
    const build = {tags: [], buildArgs: {}}
    while (args.length) {
      const arg = args.shift()
      if (arg === '-t') build.tags.push(args.shift())
      else if (arg === '-f') build.dockerfile = path.normalize(args.shift())
      else if (arg === '--build-arg') {
        const [key, ...value] = args.shift().split('=')
        build.buildArgs[key] = value.join('=')
      } else build.context = path.normalize(arg)
    }
    builds.push(build)
  }
  return builds
}

function readmeBuilds () {
  const builds = []
  for (const build of buildLines()) {
    const [image] = build.tags
    const m = /^livingdocs\/([\w-]+):(.+)$/.exec(image || '')
    if (!m || !REPOS.includes(m[1])) continue
    const counter = parseCounter(m[2])
    if (!counter) throw new Error(`README: the first tag of '${image}' is no <major>.<counter> tag`)
    Object.assign(build, counter, {repo: `livingdocs/${m[1]}`, line: counter.major + counter.suffix})
    builds.push(build)
  }
  return builds
}

function pinnedVersion (dockerfile) {
  const content = read(dockerfile)
  const m = /^ENV NODE_VERSION=(\d+\.\d+\.\d+)/m.exec(content) || /^FROM node:(\d+\.\d+\.\d+)-/m.exec(content)
  if (!m) throw new Error(`${dockerfile}: no pinned node version`)
  return m[1]
}

const nodeImages = (dockerfile) => [...read(dockerfile).matchAll(/^FROM (?:--platform=\S+ )?(node:\S+)/gm)].map((m) => m[1])
const cmpVersion = (a, b) => {
  const [x, y] = [a, b].map((v) => v.split('.').map(Number))
  return x[0] - y[0] || x[1] - y[1] || x[2] - y[2]
}

async function release ({all}) {
  const builds = readmeBuilds()
  const releases = (await getJson('https://nodejs.org/dist/index.json'))
    .map((r) => r.version.slice(1))
    .filter((v) => /^\d+\.\d+\.\d+$/.test(v))
  let readme = read('README.md')
  const changes = []

  for (const node of builds.filter((b) => b.repo === 'livingdocs/node')) {
    const pinned = pinnedVersion(node.dockerfile)
    const latest = releases.filter((v) => v.startsWith(`${node.major}.`)).sort(cmpVersion).at(-1)
    const upgrade = latest && cmpVersion(latest, pinned) > 0
    if (!upgrade && !all) {
      log(`${node.dockerfile}: node ${pinned} is the latest ${node.major}.x release`)
      continue
    }

    let dockerfile = read(node.dockerfile)
    if (upgrade) {
      dockerfile = dockerfile
        .replace(`ENV NODE_VERSION=${pinned}`, `ENV NODE_VERSION=${latest}`)
        .replace(`FROM node:${pinned}-`, `FROM node:${latest}-`)
    }
    const unavailable = []
    for (const image of new Set(nodeImages(node.dockerfile).map((i) => i.replace(pinned, latest)))) {
      const missing = await missingPlatforms(image)
      if (missing.length) unavailable.push(`${image} (${missing.join(', ')})`)
    }
    if (unavailable.length) {
      log(`${node.dockerfile}: waiting for ${unavailable.join(', ')} on Docker Hub`)
      continue
    }

    const tags = []
    for (const build of builds.filter((b) => b.line === node.line)) {
      const published = (await hubTags(build.repo, `${node.major}.`))
        .map(parseCounter)
        .filter((c) => c && c.major === node.major && c.suffix === node.suffix)
        .map((c) => c.counter)
      const next = Math.max(build.counter, ...published) + 1
      const counterTag = new RegExp(`(${build.repo}:${node.major}\\.)\\d+(${node.suffix})(?![\\w.-])`, 'g')
      readme = readme.replace(counterTag, `$1${next}$2`)
      tags.push(`${build.repo}:${node.major}.${next}${node.suffix}`)
    }
    write(node.dockerfile, dockerfile)
    changes.push({line: node.line, from: pinned, to: upgrade ? latest : pinned, tags})
    log(`${node.dockerfile}: node ${pinned} -> ${upgrade ? latest : pinned}, ${tags.join(' ')}`)
  }

  write('README.md', readme)
  return changes
}

const perPlatform = (build, platforms = PLATFORMS) =>
  platforms.map((platform) => ({...build, platform, runner: RUNNERS[platform]}))

async function plan ({force}) {
  const builds = readmeBuilds()
  const nodes = []
  const bases = []
  for (const node of builds.filter((b) => b.repo === 'livingdocs/node')) {
    const [nodeRef] = node.tags
    const version = pinnedVersion(node.dockerfile)
    const unavailable = []
    for (const image of new Set(nodeImages(node.dockerfile))) {
      const missing = await missingPlatforms(image)
      if (missing.length) unavailable.push(`${image} (${missing.join(', ')})`)
    }
    if (unavailable.length) {
      log(`${node.dockerfile}: skipped, waiting for ${unavailable.join(', ')} on Docker Hub`)
      continue
    }

    const nodeTag = nodeRef.split(':')[1]
    const buildNode = force || !(await hubTag(node.repo, nodeTag))
    if (buildNode) {
      nodes.push({
        id: `node-${nodeTag}`,
        repo: node.repo,
        tag: nodeTag,
        tags: node.tags,
        dockerfile: node.dockerfile,
        context: node.context,
        version,
        pointer_compression: node.suffix === '-pc'
      })
    }
    const missing = []
    for (const base of builds.filter((b) => b.line === node.line && b !== node)) {
      const tag = base.tags[0].split(':')[1]
      if (!buildNode && (await hubTag(base.repo, tag))) continue
      missing.push({
        id: `${base.repo.split('/')[1]}-${tag}`,
        repo: base.repo,
        tag,
        tags: base.tags,
        dockerfile: base.dockerfile,
        context: base.context,
        node_tag: nodeTag
      })
    }
    bases.push(...missing)
    const building = [buildNode && nodeRef, ...missing.map((b) => b.tags[0])].filter(Boolean)
    log(`${node.dockerfile}: ${building.length ? `build ${building.join(', ')}` : `${nodeRef} and its base images are published`}`)
  }
  return {
    nodes,
    node_builds: nodes.flatMap((n) => perPlatform(n))
      .map((n) => ({...n, build_args: n.pointer_compression ? `MAKE_JOBS=${MAKE_JOBS[n.platform]}` : ''})),
    bases,
    base_builds: bases.flatMap((b) => perPlatform(b))
  }
}

async function supportedPlatforms (build) {
  const content = read(build.dockerfile)
  const args = {}
  for (const [, key, value] of content.matchAll(/^ARG (\w+)=(\S+)/gm)) args[key] = value
  Object.assign(args, build.buildArgs)
  const stages = new Set(['scratch'])
  const missing = new Set()
  for (const [, image, stage] of content.matchAll(/^FROM (?:--platform=\S+ )?(\S+)(?: as (\S+))?/gim)) {
    const ref = image.replace(/\$\{(\w+)\}/g, (_, key) => args[key])
    if (!stages.has(ref)) for (const p of await missingPlatforms(ref)) missing.add(p)
    if (stage) stages.add(stage)
  }
  return PLATFORMS.filter((p) => !missing.has(p))
}

async function changed ({base}) {
  const files = execFileSync('git', ['diff', '--name-only', `${base}...HEAD`], {cwd: root, encoding: 'utf8'})
    .split('\n').filter(Boolean)
  const builds = []
  for (const build of buildLines()) {
    const context = path.normalize(`${build.context}/`)
    if (!files.some((f) => f === build.dockerfile || (context !== './' && f.startsWith(context)))) continue
    const [tag] = build.tags
    if (/-pc\.Dockerfile$/.test(build.dockerfile)) {
      log(`${tag}: skipped, compiling node takes too long for a test`)
      continue
    }
    const platforms = await supportedPlatforms(build)
    log(`${tag}: build for ${platforms.join(', ')}`)
    builds.push(...perPlatform({
      image: tag,
      dockerfile: build.dockerfile,
      context: build.context,
      build_args: Object.entries(build.buildArgs).map(([k, v]) => `${k}=${v}`).join('\n')
    }, platforms))
  }
  return builds
}

const [command, ...flags] = process.argv.slice(2)
if (command === 'release') {
  console.log(JSON.stringify(await release({all: flags.includes('--all')})))
} else if (command === 'plan') {
  console.log(JSON.stringify(await plan({force: flags.includes('--force')})))
} else if (command === 'changed' && flags[0]) {
  console.log(JSON.stringify(await changed({base: flags[0]})))
} else {
  log('Usage: node-images.mjs release [--all] | plan [--force] | changed <base ref>')
  process.exit(1)
}
