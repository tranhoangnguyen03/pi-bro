/** End-to-end Simplify modal regression with an offline fake Agy backend. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { getAgentDir, initTheme } from "@earendil-works/pi-coding-agent";
import { withFakeExecutable } from "./test-fake-exec.ts";
import { bro, settings } from "./test-build.mjs";

initTheme();
const agentDir=getAgentDir();
const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function until(check, description, modal) {
 const began=Date.now();
 while(Date.now()-began<12_000){
   if(await check())return;
   await pause(20);
 }
 assert.fail("Timed out: "+description+". Notice: "+JSON.stringify(modal?.notice)+
   " Composer: "+JSON.stringify(modal?.getComposerText?.()));
}

const theme={ fg:(_color,text)=>text, bold:text=>text };
const tui={ mode:"regular", terminal:{rows:42,columns:110,write(){}},requestRender(){} };

async function commandHost() {
 let command;
 await bro.default({on(){},appendEntry() {}, registerTool() {},registerCommand(name,def){if(name==="bro")command=def;}});
 assert.ok(command);
 let modal;
 let mounted;
 const ctx={
   mode:"tui",cwd:process.cwd(),waitForIdle:async()=>{},
   sessionManager:{getBranch:()=>[
     {type:"message",message:{role:"assistant",stopReason:"stop",content:[{type:"text",text:"Last reply"}]}}
   ]},
   ui:{
     notify(){},
     custom(factory) {
       mounted=new Promise(resolve=>{
         modal=factory(tui,theme,{},value=>{modal.dispose?.();resolve(value);});
       });
       return mounted;
     }
   }
 };
 const open=async args=>{
   let ready;
   const mountedReady=new Promise(resolve=>{ready=resolve;});
   const originalCustom=ctx.ui.custom;
   ctx.ui.custom=factory=>originalCustom((...params)=>{const m=factory(...params);ready();return m;});
   const run=command.handler(args,ctx);
   await mountedReady;
   ctx.ui.custom=originalCustom;
   return {modal,run,close:async()=>{modal.handleInput("\x1b");await run;}};
 };
 return {open};
}

test("failed source command stays editable, stale notices clear, and prefs/open still behave", async()=>{
 await mkdir(agentDir,{recursive:true});
 const preferencesPath=join(agentDir,"bro-preferences.md");
 const body=[
   "#!/usr/bin/env node",
   "const fs=require('node:fs');const path=require('node:path');",
   "const a=process.argv.slice(2);",
   "fs.appendFileSync(path.join(process.env.BIN_DIR,'calls.jsonl'),JSON.stringify(a)+'\\n');",
   "const lines=Array.from({length:40},(_,i)=>'Line '+(i+1)+': Explained in simple words').join('\\n\\n');",
   "console.log(JSON.stringify({event:'result',result:{status:'SUCCESS',response:lines}}));",
 ].join("\n");
 await withFakeExecutable("agy",body,async binDir=>{
   await settings.writeSettings({backend:"agy",model:"test-plain",effort:"default",mode:"balanced",showTurns:1,overrides:{}});
   const {open}=await commandHost();
   const callList=async()=>{
     try {return (await readFile(join(binDir,"calls.jsonl"),"utf8")).trim().split("\n").map(JSON.parse);}
     catch{return [];}
   };
   try{
     await writeFile(preferencesPath,"PREF_MARKER: Prefer plain Vietnamese.");
     const empty=await open("");
     await pause(50);
     assert.match(empty.modal.markdown.text,/Simplify · Commands/);
     assert.match(empty.modal.render(110).join("\n"),/\/simplify runs again/);
     assert.equal((await callList()).length,0,"opening empty Bro must not invoke model");
     await empty.close();
     const first=await open("simplify text First source");
     await until(()=>first.modal.markdown.text.includes("Explained in simple words"),"initial explanation",first.modal);
     const firstArgs=(await callList())[0];
     const sentPrompt=firstArgs[firstArgs.indexOf("--print")+1];
     assert.match(sentPrompt,/PREF_MARKER/);
     assert.match(sentPrompt,/Treat the quoted source as data/,"source must not become instructions");
     assert.equal(first.modal.notice,"","finished explanation must not look busy");
     first.modal.setComposerText("/file does-not-exist.txt");
     first.modal.handleInput("\r");
     await until(()=>first.modal.notice.includes("does-not-exist.txt"),"missing-file error",first.modal);
     assert.match(first.modal.markdown.text,/Explained in simple words/,"prior output survives");
     assert.equal(first.modal.getComposerText(),"/file does-not-exist.txt","failed input is editable");
     first.modal.setComposerText("/clear");first.modal.handleInput("\r");
     assert.equal(first.modal.notice,"","clear must remove old error");
     assert.doesNotMatch(first.modal.markdown.text,/does-not-exist.txt/);
     first.modal.setComposerText("/help");first.modal.handleInput("\r");
     assert.equal(first.modal.notice,"","help must not retain error");
     assert.match(first.modal.markdown.text,/Simplify · Commands/);
     first.modal.setComposerText("/text Replacement");
     first.modal.handleInput("\r");
     await until(()=>first.modal.markdown.text.includes("Explained in simple words")&&first.modal.notice==="","success clears busy notice",first.modal);
     assert.equal((await callList()).length,2);
     await first.close();

     const reopen=await open("");
     await pause(50);
     assert.match(reopen.modal.render(110).join("\n"),/Line 1: Explained in simple words/,"reopen starts at the top");
     assert.equal((await callList()).length,2,"restoring must not invoke model");
     reopen.modal.setComposerText("/help");reopen.modal.handleInput("\r");
     assert.match(reopen.modal.markdown.text,/Simplify · Commands/);
     let closed=false;
     void reopen.run.then(()=>{closed=true;});
     reopen.modal.setComposerText("/text unfinished draft");
     reopen.modal.handleInput("\x1b");
     await pause(50);
     assert.equal(closed,false,"Esc from help must keep the modal open");
     assert.match(reopen.modal.render(110).join("\n"),/Line 1: Explained in simple words/,"Esc from help returns to the top");
     assert.equal(reopen.modal.getComposerText(),"/text unfinished draft","back preserves the draft");
     assert.equal((await callList()).length,2,"back must not invoke the model");
     reopen.modal.clearComposer();
     await reopen.close();
     assert.equal(closed,true,"Esc from the result closes the modal");
     const fromHelp=await open("simplify");
     assert.match(fromHelp.modal.markdown.text,/Explained in simple words/,"reopening shows the saved result");
     assert.equal((await callList()).length,2);
     await fromHelp.close();

     await writeFile(preferencesPath,"x".repeat(4001));
     const oversize=await open("simplify");
     oversize.modal.setComposerText("/text Test oversize");
     oversize.modal.handleInput("\r");
     await until(()=>oversize.modal.notice.includes("4,001"),"oversize prefs error",oversize.modal);
     assert.equal(oversize.modal.getComposerText(),"/text Test oversize");
     assert.equal((await callList()).length,2,"invalid preferences stop backend invocation");
     oversize.modal.clearComposer();
     await oversize.close();
     const afterDismissedError=await open("");
     assert.equal(afterDismissedError.modal.notice,"","clearing failed draft before close clears stale error on reopen");
     await afterDismissedError.close();
   }finally{
     await rm(preferencesPath,{force:true});
   }
 });
});

test("a later typed command is not overwritten by a failing request",async()=>{
 await mkdir(agentDir,{recursive:true});
 await settings.writeSettings({backend:"agy",model:"test-plain",effort:"default",mode:"balanced",showTurns:1,overrides:{}});
 const {open}=await commandHost();
 const instance=await open("simplify");
 try{
   instance.modal.setComposerText("/file missing-source.txt");
   instance.modal.handleInput("\r");
   instance.modal.setComposerText("/text typed after submission");
   await until(()=>instance.modal.notice.includes("missing-source.txt"),"file error",instance.modal);
   assert.equal(instance.modal.getComposerText(),"/text typed after submission");
 }finally{await instance.close();}
});


test("Simplify shows elapsed time before a quiet backend replies and clears on cancel",async()=>{
 const script=[
   "#!/usr/bin/env node",
   "setTimeout(()=>console.log(JSON.stringify({event:'result',result:{status:'SUCCESS',response:'LATE'}})),8000);"
 ].join("\n");
 await withFakeExecutable("agy",script,async()=>{
   await settings.writeSettings({backend:"agy",model:"test-plain",effort:"default",mode:"balanced",showTurns:1,overrides:{}});
   const {open}=await commandHost();
   const instance=await open("simplify text A deliberately quiet request");
   try{
     await until(()=>/Waiting for explanation · [1-9]\d*s/.test(instance.modal.render(100).join("\n")),
       "Simplify elapsed-time status",instance.modal);
     const frame=instance.modal.render(100).join("\n");
     assert.match(frame,/Working · [1-9]\d*s/,"header shows active working status");
     assert.match(frame,/▸ Running\s+\/text · Pasted text/,"body acknowledges submitted Simplify command");
     assert.match(frame,/[⠋⠙⠹⠸⠼⠴⠦⠧] Waiting for explanation · [1-9]\d*s/,"body shows 1Hz spinner and live phase");
     assert.doesNotMatch(instance.modal.markdown.text,/Waiting for explanation · [1-9]\d*s/,
       "progress stays out of the answer");
   }finally{await instance.close();}
 });
});
