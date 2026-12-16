// Bundle only the new service. Reuse the live server's queue, database and adapter modules.
import {build} from "esbuild";
import path from "node:path";
import {fileURLToPath} from "node:url";
const root=fileURLToPath(new URL("../../../",import.meta.url));
await build({
  absWorkingDir:root, entryPoints:["server/scripts/check-results/consume.ts"],
  bundle:true,platform:"node",format:"esm",target:"node22",outfile:process.argv[2],write:true,
  plugins:[{name:"live-server",setup(builder){
    builder.onResolve({filter:/.*/},args=>{
      if(args.kind==="entry-point")return;
      const dep={"@paperclipai/db":"packages/db/src/index.ts","drizzle-orm":"server/node_modules/drizzle-orm/index.js","zod":"server/node_modules/zod/index.js"}[args.path];
      if(dep)return {external:true,path:"./"+dep};
      if(!args.path.startsWith("."))return;
      const local=path.relative(root,path.resolve(args.resolveDir,args.path));
      if(local.startsWith("server/src/")&&!local.includes("/check-results/")){
        return {external:true,path:"./"+local.replace(/\.js$/, ".ts")};
      }
    });
  }}]
});
await build({absWorkingDir:root,entryPoints:["server/src/services/check-results/wait.ts"],
  bundle:true,platform:"node",format:"esm",target:"node22",
  outfile:path.join(path.dirname(process.argv[2]),"assignment.mjs")});
