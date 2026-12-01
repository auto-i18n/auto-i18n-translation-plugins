// @ts-check
import { PluginTypeEnum, TypeDirNameMap, TypeEnum } from './enums.js'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createInterface } from 'node:readline/promises'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import path from 'node:path'

const registry = 'https://registry.npmjs.org/'
const registryFlag = `--registry=${registry}`
const packageDirs = [TypeEnum.CORE, ...Object.values(PluginTypeEnum)].map(type =>
    path.resolve('packages', TypeDirNameMap[type])
)

/** @param {string} version @param {string} mode */
const nextVersion = (version, mode) => {
    const match = /^(\d+)\.(\d+)\.(\d+)(?:-beta(\d+))?$/.exec(version)
    if (mode === 'current') return version
    if (!match) throw new Error(`Unsupported version: ${version}`)
    const [, major, minor, patch, beta] = match
    if (mode === 'beta') return `${major}.${minor}.${patch}-beta${Number(beta || 0) + 1}`
    if (mode === 'major') return `${Number(major) + 1}.0.0`
    if (mode === 'secondary') return `${major}.${Number(minor) + 1}.0`
    return `${major}.${minor}.${Number(patch) + 1}`
}

/** @param {string} command @param {string[]} args @param {string} [cwd] */
const run = (command, args, cwd) => {
    const result = spawnSync(command, args, { cwd, stdio: 'inherit' })
    if (result.error) throw result.error
    if (result.status !== 0)
        throw new Error(`${command} ${args[0]} failed (${result.status ?? result.signal})`)
}

const upload = async () => {
    const args = process.argv.slice(2)
    const dryRun = args.includes('--dry-run')
    const modes = args.filter(arg => arg !== '--dry-run')
    const mode = modes[0] === '--current' ? 'current' : (modes[0] ?? (dryRun ? 'current' : 'patch'))
    if (
        modes.length > 1 ||
        !['current', 'patch', 'secondary', 'major', 'beta'].includes(mode) ||
        (dryRun && mode !== 'current')
    ) {
        throw new Error(
            'Usage: pnpm upload [patch|secondary|major|beta|--current] or pnpm upload --dry-run'
        )
    }

    const packages = await Promise.all(
        [process.cwd(), ...packageDirs].map(async dir => {
            const manifest = path.join(dir, 'package.json')
            const data = JSON.parse(await readFile(manifest, 'utf8'))
            return { dir, manifest, data, version: nextVersion(data.version, mode) }
        })
    )
    const [, ...targets] = packages
    const [core] = targets
    const pending = []
    for (const target of targets) {
        const spec = `${target.data.name}@${target.version}`
        if (!dryRun) {
            const response = await fetch(
                `${registry}${encodeURIComponent(target.data.name)}/${target.version}`,
                {
                    signal: AbortSignal.timeout(10000)
                }
            )
            if (response.ok) {
                console.log(`Skipping ${spec}: already published`)
                continue
            }
            if (response.status !== 404)
                throw new Error(`Could not check ${spec}: HTTP ${response.status}`)
        }
        console.log(`${spec} -> ${registry}`)
        pending.push(target)
    }
    if (!pending.length) return

    if (!dryRun) {
        if (!process.stdin.isTTY) throw new Error('Run pnpm upload in an interactive terminal')
        const prompt = createInterface({ input: process.stdin, output: process.stdout })
        try {
            const answer = await prompt.question('Publish these packages? [y/N] ')
            if (!/^y(es)?$/i.test(answer.trim())) return
        } finally {
            prompt.close()
        }

        const auth = spawnSync('npm', ['whoami', registryFlag], { stdio: 'ignore' })
        if (auth.error) throw auth.error
        if (auth.status !== 0) run('npm', ['login', '--auth-type=web', registryFlag])

        for (const { manifest, data, version } of packages) {
            if (version !== data.version) {
                await writeFile(manifest, `${JSON.stringify({ ...data, version }, null, 4)}\n`)
            }
        }
    }

    const stage = await mkdtemp(path.join(tmpdir(), 'auto-i18n-upload-'))
    try {
        for (const dir of packageDirs) run('pnpm', ['run', 'build'], dir)

        const tarballs = pending.map(({ dir, data, version }) => {
            const tarball = path.join(stage, `${data.name}-${version}.tgz`)
            // pnpm rewrites workspace dependencies in the manifest it puts in the tarball.
            run('pnpm', ['pack', '--pack-destination', stage], dir)
            const packed = spawnSync('tar', ['-xOf', tarball, 'package/package.json'], {
                encoding: 'utf8'
            })
            if (packed.error) throw packed.error
            if (packed.status !== 0)
                throw new Error(`Could not inspect ${tarball}: ${packed.stderr.trim()}`)
            const manifest = JSON.parse(packed.stdout)
            const dependencies = {
                ...manifest.dependencies,
                ...manifest.optionalDependencies,
                ...manifest.peerDependencies
            }
            if (
                Object.values(dependencies).some(
                    spec => typeof spec === 'string' && spec.startsWith('workspace:')
                )
            ) {
                throw new Error(`${data.name} contains an unresolved workspace dependency`)
            }
            if (data.name !== core.data.name) {
                const coreDependency = manifest.dependencies?.[core.data.name]
                if (coreDependency !== core.version) {
                    throw new Error(
                        `${data.name} has core dependency ${coreDependency}, expected ${core.version}`
                    )
                }
                console.log(`${data.name} -> ${core.data.name}@${coreDependency}`)
            }
            if (dryRun) console.log(`Pack verified: ${path.basename(tarball)}`)
            return { tarball, tag: version.includes('-beta') ? 'beta' : 'latest' }
        })

        if (dryRun) return

        for (const { tarball, tag } of tarballs) {
            const publishArgs = [
                'publish',
                tarball,
                registryFlag,
                '--access=public',
                '--auth-type=web',
                '--tag',
                tag
            ]
            run('npm', publishArgs)
        }
    } finally {
        await rm(stage, { recursive: true, force: true })
    }
}

upload().catch(error => {
    console.error(error.message)
    process.exitCode = 1
})
