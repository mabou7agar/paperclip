// Standalone test double. Never log prompts, tenant data, or authorization headers.
import { createServer } from 'node:http';
const tool = 'theme_builder_compose_page_blueprint';
const args = {page_key:'home', intent:'A modern academy for creative writing', build_mode:'replace',
    section_families:['offer_hero','feature_grid','faq'],
    section_props:[{title:'Creative Writing Academy',heading:'Creative Writing Academy',headline:'Creative Writing Academy'},
        {title:'A writing workshop for every level'},{title:'Writing course questions'}]};
let composed=false;
function complete(req) {
    const messages = JSON.stringify(req.messages ?? []);
    const classifier = messages.includes('intent classifier for a website builder') || messages.includes('one listed intent');
    const finish=!classifier && composed;
    if(!classifier) composed=true;
    const native = !finish && !classifier && req.tools?.some(t => t.function?.name===tool);
    const answer = classifier ?
        {intent:'whole_page_build',build_mode:'replace',target:null,reply_language:'en',confidence:1,slots:{}} :
        finish ? {action:'final',message:'Your creative writing page is ready for review.',data:{}} :
        {action:'tool_call',tool,arguments:args,message:'Drafting your creative writing academy'};
    const message={role:'assistant',content:JSON.stringify(answer)};
    if(native) message.tool_calls=[{id:'call_academy',type:'function',function:{name:tool,arguments:JSON.stringify(args)}}];
    console.log('fixture', classifier?'classify':finish?'final':native?'native-compose':'compose');
    return {id:'chatcmpl-fixture',object:'chat.completion',created:1700000000,model:'fixture',
        choices:[{index:0,finish_reason:native?'tool_calls':'stop',message}],
        usage:{prompt_tokens:100,completion_tokens:60,total_tokens:160}};
}
let calls=0;
createServer(async (req,res)=>{
    if(req.url==='/__bf_preview_probe' && req.method==='GET') return res.end('ready');
    if(req.method!=='POST' || req.url!=='/api/v1/chat/completions' || ++calls>6) {
        res.writeHead(400); return res.end();
    }
    try {
        let body='';
        for await (const chunk of req) {
            body+=chunk;
            if(body.length>2097152) throw Error();
        }
        const value=complete(JSON.parse(body));
        console.log('ai-fake POST chat-completions -> 200');
        res.writeHead(200,{'Content-Type':'application/json'});
        res.end(JSON.stringify(value));
    } catch {res.writeHead(400);res.end();}
}).listen(8080,'0.0.0.0',()=>console.log('ai-fake listening on 8080'));
