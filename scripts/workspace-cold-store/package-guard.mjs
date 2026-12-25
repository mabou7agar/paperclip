// Build the operator against the matching runtime without replacing the live app.
import {build} from 'esbuild'
import {createHash} from 'node:crypto'
import {readFileSync} from 'node:fs'
import path from 'node:path'
import {fileURLToPath} from 'node:url'

const root = fileURLToPath(new URL('../../',import.meta.url))
const services = path.join(root,'server/src/services')
const expiration = path.join(services,'git-workspace-expiration.ts')
const restoration = path.join(services,'git-workspace-restoration.ts')
const sha = file => createHash('sha256').update(readFileSync(file)).digest('hex')
const compatible = [sha(restoration),'85db6319b3ba02a1b6bdeae133d3d62d290d22ad7f6d4b88e9d36adc9085c326']
const checks = `
import {readFileSync as readRuntime} from 'node:fs'
import {createHash as hashRuntime} from 'node:crypto'
const runtime = name => hashRuntime('sha256').update(readRuntime('./server/src/services/'+name+'.ts')).digest('hex')
if (!['${sha(expiration)}','5cb52336ddf9674baa0bb7b22c50d2b9213eb5aa300e0e9863005341473cf3ff'].includes(runtime('git-workspace-expiration')) ||
    !${JSON.stringify(compatible)}.includes(runtime('git-workspace-restoration'))) throw Error('rebuild for installed runtime')
`
const result = await build({
  entryPoints:[fileURLToPath(new URL('./guard.mjs',import.meta.url))],
  bundle:true, write:false, platform:'node', format:'esm', target:'node24',
  banner:{js:checks}, define:{__VERIFIED_OFFLINE_ARCHIVE__:"true"},
  plugins:[{name:'runtime-services',setup(context){
    context.onResolve({filter:/.*/},args=>{
      if (args.kind==='entry-point') return
      if (!args.path.startsWith('.')) {
        if (args.path.startsWith('node:')) return {path:args.path,external:true}
        const mapped = {
          '@paperclipai/db':'./packages/db/src/index.ts',
          'drizzle-orm':'./server/node_modules/drizzle-orm/index.js',
          '@paperclipai/adapter-utils/git-workspace-sync':'./packages/adapter-utils/src/git-workspace-sync.ts',
          '@paperclipai/adapter-utils/server-git':'./packages/adapter-utils/src/server-git.ts',
          '@paperclipai/adapter-utils/local-workspace-process':'./packages/adapter-utils/src/local-workspace-process.ts',
        }[args.path]
        if (!mapped) throw Error('unknown runtime dependency')
        return {path:mapped,external:true}
      }
      const resolved = path.resolve(args.importer.endsWith('/guard.mjs') ? root : args.resolveDir,args.path)
      const ts = resolved.replace(/\.js$/,'.ts')
      if ([expiration,restoration].includes(ts)) return {path:ts}
      if (!resolved.startsWith(root)) throw Error('unexpected dependency')
      return {path:'./'+path.relative(root,resolved),external:true}
    })
  }}]
})
const code=result.outputFiles[0].text
if (Buffer.byteLength(code)>120000) throw Error('operator too large')
process.stdout.write(code)
