/** Strict scoped MCP surface: status and live read only. */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { z } from 'zod';
import type { Env, McpProps } from './index.js';
import { unlockedStub } from './auth.js';
const result=(value:unknown)=>({content:[{type:'text' as const,text:JSON.stringify(value)}]});
export async function handleMcp(request:Request,env:Env,who:McpProps):Promise<Response>{
  if (!env.LIVE_OWNER_PASSWORD || who.userId !== 'owner-live-v2') return new Response('Reconnect the isolated app',{status:401,headers:{'Cache-Control':'no-store'}});
  const wa=await unlockedStub(env,who);
  const server=new McpServer({name:'whatsapp-pessoal-live',version:'0.1.1'},{
    instructions:'Read-only and on demand. No message database. Use exact E.164 number or self and explicit ISO interval; never search other conversations. A response is only what the device delivers now, not proof of complete history. Other queued messages are discarded. No sending or media download.'
  });
  server.registerTool('link_status',{
    description:'Report link status and schema names without pulling any messages.',
    inputSchema:{},annotations:{readOnlyHint:true}
  },async()=>result(await wa.linkInfo()));
  server.registerTool('read_live',{
    description:'Open a temporary session for one private conversation and explicit bounded interval. self means the linked account itself. The response may omit earlier or previously discarded messages; no cache. Set history=true to attempt one anchored older-history request if a matching new message arrives; not guaranteed. Media are type labels only.',
    inputSchema:{
      target:z.string().describe('self, exact +E.164 phone or exact PN/LID private JID'),
      from:z.string().describe('ISO timestamp including timezone, inclusive'),
      until:z.string().describe('ISO timestamp including timezone, exclusive; at most 31 days from start'),
      limit:z.number().int().min(1).max(100).default(50),
      history:z.boolean().default(false)
    },annotations:{readOnlyHint:true,openWorldHint:true}
  },async(args)=>{
    try {
      const r=await wa.readLive(args);
      return result({...r,completeHistory:false,timezone:'UTC timestamps in ISO',rows:r.rows.map(({ts,...row})=>({...row,timestamp:new Date(ts).toISOString()}))});
    }catch{return {content:[{type:'text' as const,text:'Read failed or device not paired, session busy, or invalid scope. Check status. No cached messages returned.'}],isError:true};}
  });
  const transport=new WebStandardStreamableHTTPServerTransport({sessionIdGenerator:undefined,enableJsonResponse:true});
  await server.connect(transport);
  const r=await transport.handleRequest(request);
  const headers=new Headers(r.headers);headers.set('Cache-Control','no-store');
  return new Response(r.body,{status:r.status,headers});
}