const test=require("node:test");
const assert=require("node:assert/strict");
const {parseGeneratedFiles}=require("../src/automation/ai-brain");
const {createInstaboxClient}=require("../src/automation/instabox-client");

test("accepts a bounded text source-file bundle",()=>{
  const files=parseGeneratedFiles(JSON.stringify({files:[{path:"app/src/MainActivity.java",content:"class MainActivity {}"}]}));
  assert.equal(files.length,1);
  assert.equal(files[0].path,"app/src/MainActivity.java");
});

test("rejects traversal paths and unsupported file types",()=>{
  assert.throws(()=>parseGeneratedFiles(JSON.stringify({files:[{path:"../secrets.txt",content:"x"}]})),/unsafe/i);
  assert.throws(()=>parseGeneratedFiles(JSON.stringify({files:[{path:"app/payload.bin",content:"x"}]})),/unsafe/i);
});

test("writes generated content only beneath the plan workspace",async()=>{
  const calls=[];
  const client=createInstaboxClient({
    apiKey:"ibk_test",machineName:"dev-box-server",
    fetchImpl:async(url,options)=>{
      calls.push({url:String(url),options});
      if(String(url).endsWith("/v1/machines?limit=100")) return new Response(JSON.stringify({machines:[{id:"m_test",name:"dev-box-server",status:"running"}]}),{status:200});
      return new Response(JSON.stringify({stdout:"",stderr:"",exitCode:0}),{status:200});
    }
  });
  const result=await client.writeFile({workspace:"/data/ai-agent/plan-7",relativePath:"app/src/MainActivity.java",content:"class MainActivity {}"});
  assert.equal(result.path,"/data/ai-agent/plan-7/app/src/MainActivity.java");
  const exec=calls.find(call=>call.url.endsWith("/m_test/exec"));
  assert.ok(exec);
  const command=JSON.parse(exec.options.body).cmd;
  assert.match(command,/base64 -d/);
  assert.match(command,/MainActivity\.java/);
  await assert.rejects(()=>client.writeFile({workspace:"/data/ai-agent/plan-7",relativePath:"../../outside.txt",content:"x"}),/Invalid generated file path/);
});
