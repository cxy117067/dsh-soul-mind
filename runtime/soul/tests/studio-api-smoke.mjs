
const B='http://127.0.0.1:4318';
const j=async(p,o)=>{const r=await fetch(B+p,o?{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(o)}:{});return r.json()};
const t=await j('/api/traits');
console.log('traits get:', Object.keys(t), 'owner', t.lanes.owner.traits.length, 'world', t.lanes.world.traits.length);
const r1=await j('/api/traits',{lanes:t.lanes});
console.log('traits roundtrip:', JSON.stringify(r1).slice(0,200));
const over=JSON.parse(JSON.stringify(t.lanes)); over.owner.traits.push({id:'x',strength:0.5,text:'超出上限测试'});
const r2=await j('/api/traits',{lanes:over});
console.log('over max:', JSON.stringify(r2).slice(0,160));
const bad=JSON.parse(JSON.stringify(t.lanes)); bad.world.traits[0].text='   ';
const r3=await j('/api/traits',{lanes:bad});
console.log('empty text:', JSON.stringify(r3).slice(0,160));
// mood
const m=await j('/api/mood',{label:'平静自检',reason:'控制台测试',valence:0.1,arousal:0.3,ttl_ms:60000});
console.log('mood set:', JSON.stringify(m.current).slice(0,220));
const live=await j('/api/live',{});
console.log('live refresh:', JSON.stringify(live).slice(0,260));
// tick dry
const tk=await j('/api/tick',{dry:true});
console.log('tick dry:', JSON.stringify({decayed:tk.report?.decayed,archived:tk.report?.archived?.length,merged:tk.report?.merged?.length,due:tk.report?.due?.length}).slice(0,200));
const ctx=await j('/api/context',{query:'咖啡',limit:3});
console.log('context has coffee?', /咖啡|可可/.test(ctx.text), 'len', ctx.text.length);
