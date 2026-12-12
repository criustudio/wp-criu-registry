// Local browser fixture: no production credentials or WordPress requests.
import express from 'express';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { registerWebAccessRoutes } from '../dist/web-access/routes.js';
import { loadConfig } from '../dist/config.js';
import { digest } from '../dist/web-access/store.js';

const dir = mkdtempSync(path.join(os.tmpdir(), 'tailorpress-browser-oauth-'));
const origin = 'http://127.0.0.1:4187';
const callbackOrigin = 'http://127.0.0.1:4188';
const app = express(); app.use(express.json());
const config = loadConfig({ HUB_STATE_FILE: path.join(dir, 'hub.json'), ADMIN_SESSION_SECRET: randomBytes(32).toString('hex'), NOTION_CONNECTIONS_JSON: '[]' });
const {store} = registerWebAccessRoutes(app, config, { origin, request: async () => { throw new Error('Browser fixture must not contact WordPress'); } });
const client = { client_id: 'browser-fixture', client_name: 'Prueba local Tailorpress', redirect_uris: [callbackOrigin + '/callback'], token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] };
store.data.clients.push(client);
store.data.sites.push({id:'preview',url:'https://preview.example.org',label:'Web de prueba local',secret:randomBytes(32).toString('hex'),status:'active',scopes:['content.read'],generation:1,createdAt:Date.now()});
const verifier = randomBytes(32).toString('base64url');
app.get('/start', (_req,res) => {
  store.data.tickets.push({hash:digest('codigo-solo-prueba'),siteId:'preview',generation:1,expiresAt:Date.now()+1200000}); store.save();
  const query = new URLSearchParams({client_id:client.client_id,response_type:'code',redirect_uri:client.redirect_uris[0],code_challenge:createHash('sha256').update(verifier).digest('base64url'),code_challenge_method:'S256',resource:origin+'/web-access/mcp',state:'browser-fixture'});
  res.redirect('/authorize?'+query);
});
const callback = express();
callback.get('/callback', async (req,res) => {
  if(req.query.state !== 'browser-fixture') return res.status(400).send('Estado incorrecto');
  const response=await fetch(origin+'/token',{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},body:new URLSearchParams({grant_type:'authorization_code',client_id:client.client_id,code:String(req.query.code),code_verifier:verifier,redirect_uri:client.redirect_uris[0],resource:origin+'/web-access/mcp'})});
  const tokens=await response.json();
  console.log(JSON.stringify({callbackReached:true,tokenStatus:response.status,tokenIssued:!!tokens.access_token,approval:store.data.grants.at(-1)?.approval}));
  res.status(response.ok?200:400).type('html').send(response.ok?'<h1>Vinculación de prueba completada</h1><p>OAuth completado; la conexión sigue pendiente de aprobación.</p>':'<h1>Falló el intercambio de prueba</h1>');
});
const a=app.listen(4187,'127.0.0.1'); const b=callback.listen(4188,'127.0.0.1');
console.log('Browser fixture: '+origin+'/start ; test code: codigo-solo-prueba');
for(const signal of ['SIGINT','SIGTERM']) process.on(signal,()=>{a.closeAllConnections();b.closeAllConnections();a.close();b.close();if(path.dirname(path.resolve(dir))!==path.resolve(os.tmpdir()))throw new Error('Unexpected fixture path');rmSync(dir,{recursive:true,force:true});process.exit(0);});
