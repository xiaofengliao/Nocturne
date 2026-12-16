"use strict";
const http = require("node:http");

const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");
const here = name => path.join(__dirname, name);
const api = "https://open.feishu.cn/open-apis";

function createPlayer(config, request = fetch) {
  const link = new URL(config.tableUrl);
  const songView = link.searchParams.get("view");
  const orderField = config.songOrderField?.trim();
  const songFields = [...new Set([config.attachmentField,"歌曲名","标签","原始尺寸","背后故事",orderField].filter(Boolean))];
  function orderNumber(row) {
    const value = row.fields[orderField];
    return typeof value === "number" && Number.isFinite(value) ? value : Infinity;
  }
  const source = link.pathname.match(/^\/(base|wiki)\/([a-zA-Z0-9]+)\/?$/);
  const table = link.searchParams.get("table");
  if (!source || !/^tbl[a-zA-Z0-9]+$/.test(table || "") || !config.attachmentField?.trim()
      || !config.appId || !config.appSecret) throw Error("请填写应用凭证、带 table 参数的多维表格链接和附件列名");
  let token, validUntil = 0, catalog = new Map();
  const html = fs.readFileSync(here("player.html"));
  const touchIcon = fs.readFileSync(here("apple-touch-icon.png"));
  async function call(action, endpoint, options = {}) {
    const response = await request(api + endpoint, { ...options, redirect:"error", signal:AbortSignal.timeout(20000) });
    const data = await response.json();
    if (!response.ok || data.code !== 0) {
      const code = data.code ?? response.status;
      const scopes = (data.error?.permission_violations || []).map(item => item.subject)
        .filter(subject => typeof subject === "string" && /^[a-z0-9_.:-]+$/i.test(subject));
      const hint = code === 99991672 && scopes.length ? "；可申请的权限：" + scopes.join("、") : "";
      throw Error(action + "失败，飞书错误码 " + code + hint);
    }
    return data;
  }
  async function headers() {
    if (!token || Date.now() >= validUntil) {
      const result = await call("获取应用凭证", "/auth/v3/tenant_access_token/internal", {
        method:"POST", headers:{"Content-Type":"application/json"},
        body:JSON.stringify({app_id:config.appId, app_secret:config.appSecret})
      });
      token = result.tenant_access_token;
      validUntil = Date.now() + (result.expire - 90) * 1000;
    }
    return {Authorization:"Bearer " + token, "Content-Type":"application/json"};
  }
  const logTable = config.playTableId;
  if (!/^tbl[a-zA-Z0-9]+$/.test(logTable || "") || logTable === table) throw Error("请配置单独的播放记录表 playTableId");
  let base = source[2];
  const pendingVisibility = new Map();
  let events = new Map();
  function cutoff(now) {
    const day = 86400000, offset = 8 * 3600000;
    return Math.floor((now + offset) / day) * day - offset - 29 * day;
  }
  function counts() {
    const now = Date.now(), start = cutoff(now), totals = new Map();
    for (const event of events.values()) {
      if (event.time >= start && event.time <= now) totals.set(event.song, (totals.get(event.song) || 0) + 1);
    }
    return totals;
  }
  const records = id => "/bitable/v1/apps/" + base + "/tables/" + id + "/records";
  function textField(v) {return Array.isArray(v) ? v.map(part=>part.text || "").join("") : String(v ?? "")}
  async function rows(id, action, fields, automatic = false) {
    const out = [], seen = new Set(), query = new URLSearchParams({page_size:"500"});
    const body = {field_names:fields,automatic_fields:automatic};
    if (id === table && songView) body.view_id = songView;
    for (;;) {
      const {data} = await call(action, records(id) + "/search?" + query, {
        method:"POST", headers:await headers(), body:JSON.stringify(body)
      });
      out.push(...(data.items || []));
      if (!data.has_more) return out;
      if (!data.page_token || seen.has(data.page_token)) throw Error("飞书分页标记异常");
      seen.add(data.page_token);query.set("page_token",data.page_token);
    }
  }
  function videos(files){
    return (files||[]).filter(file=>file?.file_token && file.name &&
      (/\.(mp4|mov|m4v|webm|ogv|mkv|avi|mpg|mpeg|3gp|3g2)$/i.test(file.name)||/^video\//i.test(file.type)));
  }
  function registerFile(index,song,file,story=false){
    const key=(story?"story:":"")+song+":"+file.file_token;
    const id=createHash("sha256").update(key).digest("hex");
    index.set(id,{song,story,token:file.file_token,extra:new URL(file.tmp_url||file.url||api).searchParams.get("extra")});
    return id;
  }
  async function list() {
    if (source[1] === "wiki") {
      const {data} = await call("读取知识库节点","/wiki/v2/spaces/get_node?token="+source[2],{headers:await headers()});
      if (data.node.obj_type !== "bitable") throw Error("知识库链接未指向多维表格");
      base=data.node.obj_token;
    }
    const [songs,logs] = await Promise.all([
      rows(table,"查询歌曲",songFields,true),
      rows(logTable,"查询播放记录",["播放编号","歌曲","播放时间"])
    ]);
    const now=Date.now(), start=cutoff(now), snapshot=new Map();
    for (const {fields} of logs) {
      const key=textField(fields["播放编号"]),time=Number(fields["播放时间"]), link=fields["歌曲"];
      const song=link?.link_record_ids?.[0] ?? link?.[0]?.record_id ?? link?.[0]?.link_record_ids?.[0] ?? link?.[0];
      if(key && typeof song==="string" && time>=start && time<=now) snapshot.set(key,{song,time});
    }
    for(const [key,event] of pendingVisibility){
      if(event.time<start)pendingVisibility.delete(key);
      else snapshot.set(key,event);
    }
    events=snapshot;
    const heat=counts(), next=new Map(), result=[];
    songs.sort((a,b)=>{
      if (orderField) {
        const first = orderNumber(a), second = orderNumber(b);
        if (first !== second) return first < second ? -1 : 1;
      }
      return Number(b.created_time||0)-Number(a.created_time||0) || a.record_id.localeCompare(b.record_id);
    });
    for(const row of songs){
      const song=row.record_id,tags=textField(row.fields["标签"]).trim().split(/\s+/).filter(Boolean);
      const name=textField(row.fields["歌曲名"]).trim() || "未命名歌曲";
      const fillWidth=textField(row.fields["原始尺寸"]).trim()==="0";
      const stories=videos(row.fields["背后故事"]).map(file=>({
        id:registerFile(next,song,file,true),name:file.name
      }));
      for(const file of videos(row.fields[config.attachmentField])){
        const id=registerFile(next,song,file);
        result.push({id,song,name,tags,fillWidth,stories,count:heat.get(song)||0});
      }
    }
    catalog=next;return result;
  }
  async function change(req, file, action) {
    let raw="";
    for await(const part of req){raw+=part.toString("binary");if(raw.length>8192)throw Error("提交内容过长")}
    const body=JSON.parse(Buffer.from(raw,"binary").toString("utf8"));
    if(action==="tags"){
      if(typeof body.tags!=="string")throw Error("标签格式错误");
      const tags=[...new Set(body.tags.trim().split(/\s+/).filter(Boolean))];
      if(tags.some(t=>[...t].length<2||[...t].length>5))throw Error("每个标签请填写 2–5 个字，以空格分隔");
      await call("更新歌曲标签",records(table)+"/"+file.song,{method:"PUT",headers:await headers(),body:JSON.stringify({fields:{"标签":tags.join(" ")}})});
      return {tags};
    }
    const key=body.playId;
    if(typeof key!=="string"||! /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(key))throw Error("播放编号无效");
    if(!events.has(key)){
      const time=Date.now();
      await call("新增播放记录",records(logTable)+"?client_token="+key,{method:"POST",headers:await headers(),
        body:JSON.stringify({fields:{"播放编号":key,"歌曲":[file.song],"播放时间":time}})});
      const event={time,song:file.song};events.set(key,event);pendingVisibility.set(key,event);
    }
    return {count:counts().get(file.song)||0};
  }
  return http.createServer(async (req,res) => {
    res.setHeader("Cache-Control","private, no-store");
    res.setHeader("Referrer-Policy","no-referrer");

    try {
      if(req.method==="POST"){
        const route=req.url.match(/^\/videos\/(tags|played)\/([a-f0-9]{64})$/);
        if(!route||!catalog.has(route[2])||catalog.get(route[2]).story)return res.writeHead(404).end();
        if(req.headers["content-type"]?.split(";")[0]!=="application/json")return res.writeHead(415).end();
        const result=await change(req,catalog.get(route[2]),route[1]);
        return res.writeHead(200,{"Content-Type":"application/json"}).end(JSON.stringify(result));
      }
      if (req.url === "/videos/apple-touch-icon.png" && (req.method === "GET" || req.method === "HEAD")) {
        return res.writeHead(200,{"Content-Type":"image/png","Content-Length":touchIcon.length}).end(touchIcon);
      }
      if(req.method!=="GET")return res.writeHead(405).end();
      if (req.url === "/videos/") return res.writeHead(200,{"Content-Type":"text/html; charset=utf-8"}).end(html);
      if (req.url === "/videos/list") {
        const items = await list();
        return res.writeHead(200,{"Content-Type":"application/json"}).end(JSON.stringify(items));
      }
      const match = req.url.match(/^\/videos\/play\/([a-f0-9]{64})$/);
      const file = match && catalog.get(match[1]);
      if (!file) return res.writeHead(404).end();

      const query = new URLSearchParams({file_tokens:file.token});
      if (file.extra) query.set("extra",file.extra);
      const {data} = await call("获取附件播放地址", "/drive/v1/medias/batch_get_tmp_download_url?" + query,{headers:await headers()});
      const location = new URL(data.tmp_download_urls[0].tmp_download_url);
      if (location.protocol !== "https:") throw Error("飞书未返回 HTTPS 播放地址");
      res.writeHead(302,{Location:location.href}).end();
    } catch (error) {
      res.writeHead(502,{"Content-Type":"application/json"}).end(JSON.stringify({error:error.message}));
    }
  });
}
if (require.main === module) {
  const config = JSON.parse(fs.readFileSync(here("config.json"),"utf8").replace(/^\uFEFF/,""));
  createPlayer(config).listen(config.port || 3010,"127.0.0.1",()=>console.log("播放器已启动 /videos/"));
}
module.exports = {createPlayer};
