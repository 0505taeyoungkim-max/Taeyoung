const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = Number(process.env.PORT || 3000);
const API_KEY = process.env.OPENAI_API_KEY;
const MODEL = process.env.OPENAI_MODEL || 'gpt-4.1-mini';
const ROOT = __dirname;

function send(res, status, body, type='application/json; charset=utf-8') {
  res.writeHead(status, {'Content-Type': type, 'Cache-Control':'no-store'});
  res.end(type.startsWith('application/json') ? JSON.stringify(body) : body);
}
function readBody(req, limit=22*1024*1024) {
  return new Promise((resolve,reject)=>{
    let size=0, chunks=[];
    req.on('data',c=>{size+=c.length;if(size>limit){reject(new Error('업로드 용량이 너무 큽니다. 사진 크기나 장수를 줄여 주세요.'));req.destroy();}else chunks.push(c)});
    req.on('end',()=>{try{resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))}catch(e){reject(new Error('요청 데이터 형식이 올바르지 않습니다.'))}});
    req.on('error',reject);
  });
}
function extractText(data) {
  if (data.output_text) return data.output_text;
  const parts=[];
  for (const item of (data.output||[])) for (const c of (item.content||[])) if(c.type==='output_text' && c.text) parts.push(c.text);
  return parts.join('\n');
}
function cleanJson(text) {
  const t=text.trim().replace(/^```(?:json)?\s*/i,'').replace(/\s*```$/,'');
  try{return JSON.parse(t)}catch{}
  const a=t.indexOf('['), b=t.lastIndexOf(']');
  if(a>=0&&b>a) return JSON.parse(t.slice(a,b+1));
  throw new Error('AI 응답에서 문제 데이터를 읽지 못했습니다. 다시 생성해 주세요.');
}
function validateQuestions(qs) {
  if(!Array.isArray(qs)||!qs.length) throw new Error('AI가 문제를 생성하지 못했습니다. 자료를 더 선명하게 올리거나 범위를 입력해 주세요.');
  for(let i=0;i<qs.length;i++){
    const q=qs[i];
    if(!q.question||q.answer===undefined) throw new Error(`${i+1}번 문제에 질문 또는 정답이 없습니다.`);
    if(q.type==='mcq'){
      if(!Array.isArray(q.options)||q.options.length!==5) throw new Error(`${i+1}번 객관식 선택지가 5개가 아닙니다.`);
      q.answer=Number(q.answer);
      if(!Number.isInteger(q.answer)||q.answer<1||q.answer>5) throw new Error(`${i+1}번 객관식 정답 번호가 잘못되었습니다.`);
    } else if(q.type==='short') q.answer=String(q.answer);
    else throw new Error(`${i+1}번 문제 유형이 올바르지 않습니다.`);
    q.explanation=String(q.explanation||'');
  }
  return qs;
}
const server=http.createServer(async(req,res)=>{
  const url=new URL(req.url,'http://localhost');
  if(req.method==='GET' && url.pathname==='/api/health') return send(res,200,{ok:true,configured:Boolean(API_KEY),model:MODEL});
  if(req.method==='POST' && url.pathname==='/api/grade'){
    if(!API_KEY) return send(res,503,{error:'서버에 OpenAI API 키가 설정되지 않았습니다.'});
    try{
      const body=await readBody(req, 256*1024);
      const prompt=`당신은 중학교 역사 교사입니다. 학생의 서술형 답안을 공정하게 채점하세요. 표현이 모범 답안과 달라도 핵심 의미가 맞으면 정답으로 인정하세요.
문제: ${body.question||''}
모범 답안 및 핵심 요소: ${body.expected||''}
학생 답안: ${body.response||''}
학습 수준: ${body.level||'중학교 2학년'}
JSON 객체만 반환: {"correct":true 또는 false,"feedback":"학생 답안에 대한 짧고 쉬운 설명","modelAnswer":"모범 답안"}`;
      const upstream=await fetch('https://api.openai.com/v1/responses',{method:'POST',headers:{'Authorization':`Bearer ${API_KEY}`,'Content-Type':'application/json'},body:JSON.stringify({model:MODEL,input:prompt,text:{format:{type:'json_object'}}})});
      const raw=await upstream.json();
      if(!upstream.ok) return send(res,upstream.status,{error:raw?.error?.message||'서술형 채점에 실패했습니다.'});
      const graded=cleanJson(extractText(raw));
      return send(res,200,{correct:Boolean(graded.correct),feedback:String(graded.feedback||''),modelAnswer:String(graded.modelAnswer||body.expected||'')});
    }catch(err){return send(res,400,{error:err.message||'서술형 채점 중 오류가 발생했습니다.'});}
  }
  if(req.method==='POST' && url.pathname==='/api/generate'){
    if(!API_KEY) return send(res,503,{error:'서버에 OpenAI API 키가 설정되지 않았습니다. README의 설정 방법을 확인해 주세요.'});
    try{
      const body=await readBody(req);
      const count=Math.max(1,Math.min(100,Number(body.count)||10));
      const kind=body.kind||'객관식만';
      const shortCount=kind==='서술형만'?count:kind==='객관식만'?0:Math.round(count*(Number(body.shortRatio)||30)/100);
      const mcqCount=count-shortCount;
      const prompt=`당신은 한국 중학교 역사 교사입니다. 첨부된 학습 자료와 사용자가 입력한 범위만을 바탕으로 시험 문제를 만드세요.\n단원: ${body.unit||'자료 기준'}\n학습 수준: ${body.level||'중학교 2학년'}\n총 문제 수: 정확히 ${count}개 (5지선다 객관식 ${mcqCount}개, 서술형 ${shortCount}개)\n출제 중심: ${body.focus||'역사적 사건의 흐름'}\n연도 암기 문제: ${body.excludeYears?'제외':'포함'}\n자료 제한: ${body.sourceOnly?'제공 자료에 실제로 나타난 내용 위주로 출제. 자료에 없는 인물·사건·세부 사실을 임의로 추가하지 말 것. 자료가 불분명하면 해당 내용을 문제로 만들지 말 것.':'제공 자료를 중심으로 일반적인 교과 지식도 보조적으로 활용 가능'}\n추가 범위: ${body.scope||'별도 설명 없음'}\n중요 조건: 객관식은 선택지 정확히 5개. 선택지는 서로 겹치지 않고 정답은 하나만 명확해야 함. 정답과 해설은 자료에 근거. 단순 연도 암기보다 사건의 흐름, 원인과 결과, 개념의 차이를 우선. 난이도는 중학교 수준. 문제에 정답을 노출하지 말 것. 객관식 answer는 1~5 숫자, 서술형 answer는 핵심어를 포함한 모범 답안 문자열. explanation은 중학생이 이해할 수 있는 짧은 이유. 서술형은 핵심 채점 요소를 answer에 포함.\n반드시 JSON 객체만 출력하세요. 최상위 형식은 {"questions":[{"type":"mcq","question":"질문","options":["보기1","보기2","보기3","보기4","보기5"],"answer":1,"explanation":"이유"},{"type":"short","question":"질문","answer":"모범 답안","explanation":"채점 핵심과 이유"}]}`;
      const content=[{type:'input_text',text:prompt}];
      for(const img of (body.images||[])){
        if(!img.data||!/^data:image\/(png|jpeg|jpg|webp|gif);base64,/.test(img.data)) continue;
        content.push({type:'input_image',image_url:img.data});
      }
      const upstream=await fetch('https://api.openai.com/v1/responses',{
        method:'POST',headers:{'Authorization':`Bearer ${API_KEY}`,'Content-Type':'application/json'},
        body:JSON.stringify({model:MODEL,input:[{role:'user',content}],text:{format:{type:'json_object'}}})
      });
      const raw=await upstream.json();
      if(!upstream.ok){const msg=raw?.error?.message||'AI 서비스 요청에 실패했습니다.';return send(res,upstream.status,{error:msg});}
      let parsed=cleanJson(extractText(raw));
      const questions=Array.isArray(parsed)?parsed:parsed.questions;
      return send(res,200,{questions:validateQuestions(questions)});
    }catch(err){return send(res,400,{error:err.message||'문제 생성 중 오류가 발생했습니다.'});}
  }
  if(req.method==='GET' && (url.pathname==='/'||url.pathname==='/index.html')){
    const html=fs.readFileSync(path.join(ROOT,'index.html'));
    res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'});return res.end(html);
  }
  send(res,404,{error:'페이지를 찾을 수 없습니다.'});
});
server.listen(PORT,()=>console.log(`역사 시험 도우미 실행 중: http://localhost:${PORT}`));
