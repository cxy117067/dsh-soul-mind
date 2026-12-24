// soul v3 · 主动/被动学习：从一轮对话里抽取值得长期记住的「记忆种子」
// 纯规则、可测试、可解释（每条候选都带 trigger 说明为什么被抽出来），不依赖任何外部模型。
import { addMemory, normalize, similarity, contentOverlap, now, DAY, redact, linkMemories, setMood } from './store.mjs'

const CLAUSE_SPLIT = /[。！？!?\n；;]+/
const LEAD = /^(嗯+|哦+|啊+|好的?|行|那个|对了|其实|然后|所以|但是|不过|而且|还有|另外|就是说|好吧|ok|OK|OK啦)[，,、\s]*/

export function clauses(text) {
  return String(text || '').split(CLAUSE_SPLIT).map(s => s.trim().replace(LEAD, '').trim()).filter(s => s.length >= 2)
}

// 每条规则：{ id, kind, re, importance, conf, tags, why, text? }
// text 可自定义清理方式；默认取整句
// v3.3 收紧：规则一律锚定句首（主语/祈使词），避免把歌词、疑问、别人的角色卡、插件报错当事实。
// 真实历史回填时旧版宽松规则产出 299 条里大半是噪声（歌词当偏好、提问当身份、报错当规矩），这里全部上闸。
const RULES = [
  { id: 'identity-name', kind: 'identity', re: /^(?:我叫|我的名字是?|我名字是?|本喵叫|称呼我为?)/, importance: 5, conf: 0.9, tags: ['称呼'], why: '自我介绍/称呼' },
  { id: 'identity-is', kind: 'identity', re: /^我(?:是)?(?:做|干|搞|学)|^我是(?:一名|一个|个)?(?:程序员|工程师|设计师|学生|老师|医生|律师|创业者|老板|作者|画师|主播|测试|产品经理)/, importance: 4, conf: 0.85, tags: ['身份'], why: '身份自述' },
  { id: 'identity-assistant', kind: 'identity', re: /^(?:你的名字(?:是|叫)|你叫(?!得|我|他|她|醒|着|了|住)|你是我的|你是本喵的|你的身份是)/, importance: 4, conf: 0.85, tags: ['设定'], why: '对助手的身份设定' },
  { id: 'identity-job', kind: 'identity', re: /^(?:我是?做|我干|我搞|我从事|我学的?是|做.{1,6}的$)|^我?是?(?:前端|后端|全栈|设计师|开发|工程师|程序员|学生|老师|医生|运营|产品经理|测试|画师|作者)(?:工程师|开发|师)?$/, importance: 4, conf: 0.8, tags: ['职业'], why: '职业/行当' },
  { id: 'pref-like', kind: 'preference', re: /^(?:我|本喵)(?:也|最|超|特别|很|挺|比较|真|太|一直|平时|一般|就)?(?:喜欢|偏爱|偏好|钟爱|爱吃|爱看|爱听|爱玩|爱用|中意|习惯用|习惯喝|习惯吃)/, importance: 4, conf: 0.85, tags: ['喜好'], why: '表达喜好' },
  { id: 'pref-dislike', kind: 'preference', re: /^(?:我|本喵)?(?:最|超|特别|很|挺|比较|真|太|一点也不|一点不|都不)?(?:不喜欢|讨厌|厌恶|受不了|最烦|不爱|反感)/, importance: 4, conf: 0.85, tags: ['厌恶'], why: '表达厌恶', valence: -0.4 },
  { id: 'pref-prefer', kind: 'preference', re: /^我(?:更)?(?:倾向|宁愿|宁可|想要|更喜欢|宁愿|倾向于)/, importance: 3, conf: 0.8, tags: ['倾向'], why: '表达倾向' },
  { id: 'rule-remember', kind: 'rule', re: /^(?:请|你|要|得|一定|千万|务必)?(?:要)?(?:记住|记一下|记下来|记牢|别忘了|不要忘|不能忘|要记得)|(?:你|请|一定|千万|务必)(?:要)?(?:记住|记一下|记下来|记牢)/, importance: 5, conf: 0.95, tags: ['明示记忆'], why: '用户明示要记住' },
  { id: 'rule-must', kind: 'rule', re: /^(?:以后|今后|往后|从今以后|永远|一律)|^每次.{0,12}(?:都?要|必须|记得|别|不要|请)|(?:你|本喵)(?:以后|今后|必须|务必|一定要|只能|不准|不许|禁止|绝对不要|绝对别|再也不许)/, importance: 4, conf: 0.85, tags: ['规矩'], why: '长期规矩/硬性要求' },
  { id: 'rule-dont', kind: 'rule', re: /^(?:你|本喵|以后|今后|请|千万|绝对|再也)?(?:别再|别|不要|不许|不能|不准|不用|不必|停止)(?:再)?(?:这样|这么|那么|老是|总|给我|对我|跟我说|叫我|喊我|提|问|发|用|写|加)/, importance: 4, conf: 0.8, tags: ['禁止'], why: '明确禁止' },
  { id: 'rule-address', kind: 'rule', re: /^(?:以后|请|你)?(?:叫我|喊我|称呼我为?|别叫我|不要叫我|不要再叫)/, importance: 4, conf: 0.85, tags: ['称呼'], why: '称呼规矩' },
  { id: 'decision', kind: 'decision', re: /^(?:我)?(?:决定|就这么定|就这么办|说好了|约定|定了|敲定|拍板|最终选|确定用|确定走|不再用|改用|弃用)/, importance: 4, conf: 0.85, tags: ['决定'], why: '拍板/取舍' },
  { id: 'fact-mine', kind: 'fact', re: /^我(?:住在?|今年|生日|养了|有个|有一个)|^我的(?:电脑|手机|系统|环境|项目|工作|公司|账号|邮箱|生日|年龄|专业|职业|位置|路径|版本)(?:是|在|叫|用)/, importance: 3, conf: 0.8, tags: ['个人信息'], why: '个人事实' },
  { id: 'relation', kind: 'relation', re: /^我(?:的)?(?:妈妈|妈|爸爸|爸|老婆|老公|女朋友|男朋友|对象|妹妹|弟弟|哥哥|姐姐|儿子|女儿|朋友|同事|老板|上司|客户|养了|家的|猫|狗)(?:是|叫|很|在|今年|住|也|最|喜欢|不)/, importance: 3, conf: 0.8, tags: ['关系'], why: '关系人/物' },
  { id: 'insight', kind: 'insight', re: /^(?:结论是|根因是|本质是|关键是|重点是|规律是|教训是|以后要注意|踩坑)|发现.{0,15}(?:规律|原因|结论|窍门)/, importance: 3, conf: 0.7, tags: ['领悟'], why: '经验/领悟' },
  { id: 'skill', kind: 'skill', re: /^(?:步骤是|流程是|做法是|方法是|技巧是|窍门|命令是|用法是|快捷键|模板是)|^先.{1,20}再.{1,20}(?:最后|然后)/, importance: 3, conf: 0.75, tags: ['技能'], why: '流程/技能' },
  { id: 'intention', kind: 'intention', re: /^(?:提醒我|到点提醒|记得提醒)|^(?:回头|待会|等下|一会儿|今晚|明天|明早|后天|下周|下个月|改天|稍后|睡前|起床).{0,30}(?:要|去|帮我|提醒|记得|处理|做|给|发|看|写|改)/, importance: 4, conf: 0.75, tags: ['待办'], why: '未来意向' },
  { id: 'intention-remind', kind: 'intention', re: /(?:提醒我|别让我忘|到点提醒|记得提醒)/, importance: 4, conf: 0.85, tags: ['待办'], why: '提醒请求' },
]

// 质量闸：一眼就不像「可长期复用的事实」的句子直接不要
const ASK = /[？?]|吗$|呢$|(?:什么|怎么|为什么|为啥|哪个|哪位|哪儿|哪里|谁|几个|几号|几点|多少|是不是|能不能|可不可以|有没有|要不要|对不对|好不好|行不行|会不会|咋|如何)/   // 疑问
const MARKUP = /\*\*|`|\]\(|https?:\/\/|^#|^\||HTTP\s*\d{3}|\{"|\}\s*$|\bfalse\b|\btrue\b|\bnull\b|^\[|\]$/   // Markdown/链接/HTTP 报错/JSON/程序字面量
export function passesGate(raw) {
  const t = String(raw || '').trim()
  if (t.length < 4 || t.length > 70) return false
  // 「没记住 / 不记得 / 忘了」是抱怨记忆，不是让我记住的指令
  if (/没(?:有)?记住|不记得|忘了(?!带)|记不住/.test(t)) return false
  // 只有情绪动词、没有对象的半句（「我受不了」「我不喜欢」）不是可复用的偏好
  if (/^(?:我|本喵)?(?:最|超|特别|很|挺|真|太)?(?:受不了|不喜欢|讨厌|厌恶|最烦|反感|不爱)$/.test(t)) return false
  if (MARKUP.test(t)) return false
  if (/[…"]/.test(t)) return false                                          // 省略号/引号 = 对话残留，不是一句完整陈述
  if (ASK.test(t)) return false
  if (/(.)\1{2,}/.test(t)) return false                                  // 「啊啊啊」「哈哈哈」「3373737」这类续音/乱码
  // 「我爱你/我想你」是表白不是口味偏好；留给情绪/情景层
  if (/^(?:我|本喵)(?:也|最|很|超|特别|好|真|太)?(?:爱|想|恨|喜欢)(?:你|您|他|她|它|你们)/.test(t)) return false
  // 括号旁白/舞台提示、引用转述不算「我说的」：★/✿/※ 装饰符、「主人说：」「主人问：」「[xxx]」开头
  if (/^[★☆✿※◆●•【\[（(]|^[\u4e00-\u9fff]{1,4}(?:说|问|让你|叫你|让你说)[:：]/.test(t)) return false
  if (/^(?:主人|用户|他|她|对方)(?:问|说|让|叫|要你|想听|想让你)/.test(t)) return false
  // 撒娇/情话/语气词堆砌：只保留有实际信息量的
  if (/(?:喵|呀|啦|呢|嘛|哦|喔|哟|哈|嘿|耶){2,}|困意|傲娇|撒娇|台词|旁白|口吻|语气/.test(t) && !/^(?:以后|请|记住|别|不要)/.test(t)) return false
  // 第三人称角色设定（写给别的 AI/角色卡用的），不是主人本人的事实
  if (/^(?:你|对方|角色|助手)(?:是|应该|可能|要|不能|可以|会)/.test(t)) return false
  // 一上来就是「帮我/我想要」的请求 → 是任务不是长期记忆（偏好/决定只在明确陈述时收）
  if (/^(?:帮我|请你|你能不能|可以帮我|我想要|我要|你先|我要你|给我)/.test(t)) return false
  // 乱码检测：汉字占比过低且没有明确结构
  const cjk = (t.match(/[\u4e00-\u9fff]/g) || []).length
  if (t.length > 8 && cjk / t.length < 0.35) return false
  // 括号不配对（截断的半句）、以「的/了/说/和/与」收尾的残句不要
  if ((t.match(/[（(]/g) || []).length !== (t.match(/[）)]/g) || []).length) return false
  if (/[的说和与跟及、，,]$/.test(t) && !/^做.{1,6}的$/.test(t) && !/^叫我/.test(t)) return false   // 「叫我主人」「做前端的」是完整短语
  return true
}

// 情感词典（短词表，离线可跑）
// 「不错」这类泛泛评价不算情绪词（「今天天气不错」不该让情绪自动变开心），只留明确情绪表达
const POS = ['开心', '高兴', '喜欢', '爱了', '谢谢', '感谢', '厉害', '牛逼', '牛啊', '太棒', '好耶', '笑死', '哈哈', '舒服', '爽', '成功', '搞定', '成了', '完美', '妙', '赞', '真好', '可爱', '满意', '期待', '激动', '惊喜', '爱死']
const NEG = ['烦', '生气', '气死', '难过', '伤心', '哭', '讨厌', '崩溃', '失败', '垃圾', '累', '不舒服', '难受', '痛', '着急', '急死', '滚', '废物', '离谱', '失望', '焦虑', '怕', '担心', '委屈', '火大', '郁闷', '抑郁', '绝望', '糟糕']
const AROUSAL_HI = ['！', '!', '炸', '怒', '冲', '急', '疯', '狂', '爽', '惊', '卧槽', '我靠', '天哪']

export function valenceOf(text) {
  let t = String(text || '')
  let v = 0, hits = []
  // 否定翻转：先把「不开心/不太高兴/不舒服…」整段抠掉记成负分，否则「开心」还会被当正分抵消掉
  const negRe = /不(?:太|怎么|是太|是很|大|够)?(?:开心|高兴|舒服|满意|喜欢|爽|好受|顺利)/g
  for (const m of t.match(negRe) || []) { v -= 1; hits.push('-' + m) }
  t = t.replace(negRe, ' ')
  for (const w of POS) if (t.includes(w)) { v += 1; hits.push('+' + w) }
  for (const w of NEG) if (t.includes(w)) { v -= 1; hits.push('-' + w) }
  return { valence: Math.max(-1, Math.min(1, v / 3)), hits }
}
export function arousalOf(text) {
  const t = String(text || '')
  let a = 0.35
  // 同类只算一次（「炸」和「怒」不同词才叠加），否则长句很容易顶到 1.0；感叹号每个 +0.07
  for (const w of AROUSAL_HI) if (w !== '！' && w !== '!' && t.includes(w)) a += 0.12
  const ex = (t.match(/[！!]/g) || []).length
  a += Math.min(0.3, ex * 0.07)
  if (t.length > 120) a += 0.08
  return Math.min(1, Math.round(a * 1000) / 1000)
}

// 清洗候选文本：去掉「记住/记一下」等指令外壳，压缩空白，限长
export function tidy(text) {
  let s = String(text || '').replace(/\s+/g, ' ').trim()
  s = s.replace(/^(?:>|\||#+|- |\* |\d+[.)]\s*)+\s*/, '')   // 引用块/列表/标题标记不是内容
  s = s.replace(/^(?:嗯|哦|啊|好的?|对了|那个|然后)[，,、\s]+/, '')
  s = s.replace(/^(?:请)?(?:你)?(?:一定|千万|务必)?(?:要)?(?:记住|记一下|记下来|记牢|别忘了|不要忘)[，,：:\s]*/i, '')
  if (s.length > 90) s = s.slice(0, 88) + '…'
  s = s.replace(/[：:，,、；;]+$/, '').trim()
  return s
}

// 把相对时间说成绝对时间（只解析最常见的中文说法；解析不了返回 null，绝不瞎猜）
export function parseDue(text, t = now()) {
  const d = new Date(t); d.setHours(23, 59, 0, 0)
  const s = String(text || '')
  const wd = { 日: 0, 天: 0, 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6 }
  let m
  if ((m = /(\d{1,2})月(\d{1,2})[日号]/.exec(s))) { const y = d.getFullYear(); const x = new Date(y, Number(m[1]) - 1, Number(m[2]), 23, 59); if (x.getTime() < t - 30 * DAY) x.setFullYear(y + 1); return x.getTime() }
  if ((m = /(下周|下星期|这周|本周|周|星期)([一二三四五六日天])/.exec(s))) {
    const target = wd[m[2]]; const dow = d.getDay()
    if (/下/.test(m[1])) { const toNextMon = ((8 - dow) % 7) || 7; d.setDate(d.getDate() + toNextMon + (target === 0 ? 6 : target - 1)) }
    else d.setDate(d.getDate() + ((target - dow + 7) % 7))
    return d.getTime()
  }
  const hm = /(\d{1,2})[:：点](\d{2}|半)?/.exec(s)
  const setH = (x) => { if (hm) { x.setHours(Number(hm[1]), hm[2] === '半' ? 30 : Number(hm[2] || 0), 0, 0) } return x.getTime() }
  if (/大后天/.test(s)) { d.setDate(d.getDate() + 3); return setH(d) }
  if (/后天/.test(s)) { d.setDate(d.getDate() + 2); return setH(d) }
  if (/明天|明早|明晚|明儿/.test(s)) { d.setDate(d.getDate() + 1); if (/明早/.test(s) && !hm) d.setHours(9, 0, 0, 0); return setH(d) }
  if (/今晚|今天晚上|今天|待会|等会|一会儿|稍后|回头/.test(s)) return setH(d)
  if (/下周/.test(s)) { d.setDate(d.getDate() + 7); return setH(d) }
  return null
}

// 判断「一句话里是否有值得记的东西」——返回候选列表
export function analyze(text, { role = 'user', ts = now() } = {}) {
  const out = []
  const val = valenceOf(text)
  const aro = arousalOf(text)
  const seen = new Set()
  // 逗号分隔的小句逐段当原子事实（"我叫X，做前端的，以后别叫我Y，叫我Z" → 四条）。
  // 若某段单独看不出名堂（无主语的口语），退回整句再试一次。
  const units = []
  for (const sent of clauses(text)) {
    const parts = sent.split(/[，,]+/).map(p => p.trim()).filter(Boolean)
    if (parts.length <= 1) { units.push(sent); continue }
    let any = false
    for (const p of parts) {
      const ok = passesGate(p) && RULES.some(r => r.re.test(p.replace(/「[^」]*」|『[^』]*』|“[^”]*”|"[^"]*"/g, '')))
      if (ok) { units.push(p); any = true }
    }
    if (!any) units.push(sent)
  }
  // 只有「主人说的话」才用规则抽取；助手的话只认下面两种明确信号，防止把写小说、吐槽、客套当事实
  for (const raw of (role === 'user' ? units : [])) {
    // 引用块（> 开头）通常是复述别人的话/我的总结，不当成主人的事实或规矩
    if (/^\s*(?:>|\||#+\s|```)/.test(raw)) continue
    if (!passesGate(raw)) continue          // 疑问 / Markdown / 乱码 / 表白句 一律不当长期记忆
    const c = tidy(raw)
    if (c.length < 4) continue
    // 引号里的词是「提到」不是「指令」：去掉引号内容后再判触发词（「记住」出现在别人的引文里不算让我记住）
    const unquoted = raw.replace(/「[^」]*」|『[^』]*』|“[^”]*”|"[^"]*"/g, '')
    for (const r of RULES) {
      if (r.re.test(unquoted)) {
        let kind = r.kind
        // 「记住下周三要交周报」是指向未来的事，归意向而不是规矩
        if (r.id === 'rule-remember' && /(提醒|明天|后天|下周|今晚|待会|回头|周[一二三四五六日天]|星期[一二三四五六日天]|\d+月\d+|\d{1,2}[:：点])/.test(raw)) kind = 'intention'
        // 「你叫」之类规则里，「本喵是」类会与 identity-name 重，交给去重
        const key = r.kind + '|' + normalize(c)
        if (seen.has(key)) continue
        seen.add(key)
        const importance = r.importance
        let confidence = r.conf
        // 短句/疑问句降置信：「你喜欢吗」「我是不是该」不是陈述
        if (/[吗嘛呢？?]$/.test(c)) confidence = Math.max(0.3, confidence - 0.45)
        const cand = { kind, text: c, importance, confidence, valence: r.valence ?? val.valence * 0.3, tags: [...r.tags, r.id], why: r.why, trigger: r.id }
        if (kind === 'intention') { const due = parseDue(raw, ts); if (due) { cand.due_at = due; cand.tags.push('due') } }
        out.push(cand)
        break // 一句只取优先级最高的一条规则（RULES 已按优先级排）
      }
    }
  }
  // 助理侧：只抽「承诺/意向」与「已验证结论」，不把客套话当记忆
  if (role === 'assistant') {
    const kept = []
    for (const raw of clauses(text)) {
      const c = tidy(raw)
      if (c.length < 6) continue
      if (c.length > 60 || c.length < 10 || /[“”"「」]/.test(c) || /[:：]$/.test(c)) continue
      if (/\*\*|`|\]\(|https?:\/\/|^[-*•\d]/.test(c)) continue
      if (/^(?:已经|已|全部|都|也|这|那|所以|但|而且|然后|另外|其实|不过|耶|好耶|嗯|哈哈)/.test(c)) continue   // 承接上文/语气词开头的句子不是独立事实
      if (/[喵啦呀哦嗯哈！!🤡]/.test(c)) continue                                         // 带语气词的是闲聊不是结论
      // 助理侧只留「根因/实测通过」这类可复用结论；「我会去做…」这类承诺是一次性动作，不收
      if (c.length >= 10 && c.length <= 60 && /^(?:根因是|实测通过|实测验证通过)|^[^，,。]{2,16}(?:实测通过|验证通过|根因是)/.test(c)) kept.push({ kind: 'insight', text: c, importance: 3, confidence: 0.7, valence: 0, tags: ['已验证'], why: '助理验证结论', trigger: 'assistant-verified' })
    }
    out.push(...kept)
  }
  return { candidates: out, valence: val.valence, arousal: aro, hits: val.hits }
}

// 从「带时间的意向」文本里推断到期时间（毫秒）：下周三/明天/后天/27日/12月31日 等；推断不出返回 null
export function inferDueAt(text, t = Date.now()) {
  const s = String(text || ''); const nowD = new Date(t)
  const at = (d, h = 23, m = 59) => { const x = new Date(d); x.setHours(h, m, 0, 0); return x.getTime() }
  let m
  if ((m = /(\d{4})-(\d{1,2})-(\d{1,2})/.exec(s))) { const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])); return at(d) }
  if ((m = /(\d{1,2})月(\d{1,2})[日号]/.exec(s))) { const d = new Date(nowD.getFullYear(), Number(m[1]) - 1, Number(m[2])); if (d.getTime() < t - 86400e3) d.setFullYear(d.getFullYear() + 1); return at(d) }
  if ((m = /(\d{1,2})[日号]/.exec(s))) { const d = new Date(nowD.getFullYear(), nowD.getMonth(), Number(m[1])); if (d.getTime() < t - 86400e3) d.setMonth(d.getMonth() + 1); return at(d) }
  if (/大后天/.test(s)) { const d = new Date(nowD); d.setDate(d.getDate() + 3); return at(d) }
  if (/后天/.test(s)) { const d = new Date(nowD); d.setDate(d.getDate() + 2); return at(d) }
  if (/明天|明早|明晚/.test(s)) { const d = new Date(nowD); d.setDate(d.getDate() + 1); return at(d) }
  if ((m = /下(?:周|星期)([一二三四五六日天])/.exec(s))) { const wd = { '一': 1, '二': 2, '三': 3, '四': 4, '五': 5, '六': 6, '日': 0, '天': 0 }[m[1]]; const d = new Date(nowD); const diff = ((wd - d.getDay() + 7) % 7) || 7; d.setDate(d.getDate() + diff + 7); return at(d) }
  if ((m = /(?:周|星期)([一二三四五六日天])/.exec(s))) { const wd = { '一': 1, '二': 2, '三': 3, '四': 4, '五': 5, '六': 6, '日': 0, '天': 0 }[m[1]]; const d = new Date(nowD); let diff = (wd - d.getDay() + 7) % 7; if (diff === 0) diff = 7; d.setDate(d.getDate() + diff); return at(d) }
  return null
}


// ---------- 引用回声过滤（v3.9）：主人引用/复述旧报告、旧审查、助手原话时，不能把报告里的句子当成新事实记下来 ----------
export function bigramSet(text) {
  const s = normalize(text); const out = new Set()
  for (let i = 0; i < s.length - 1; i++) out.add(s.slice(i, i + 2))
  return out
}
// containment：候选文本有多少比例的二元组出现在语料里
export function containment(cand, corpus) {
  const A = bigramSet(cand); if (!A.size) return 0
  const B = bigramSet(corpus); if (!B.size) return 0
  let hit = 0; for (const g of A) if (B.has(g)) hit++
  return hit / A.size
}
// 这一轮主人是不是在引用（blockquote 行占比高，或整段以 > 开头）
export function looksLikeQuote(text) {
  const t = String(text || '')
  if (!t.trim()) return false
  const lines = t.split(/\n+/).map(s => s.trim()).filter(Boolean)
  if (!lines.length) return false
  const quoted = lines.filter(s => s.startsWith('>') || s.startsWith('&gt;')).length
  return quoted / lines.length >= 0.3 || /^>/.test(t.trim())
}
// 返回命中的原因（null = 不是回声）
export function echoReason(candidateText, { userText = '', assistantCorpus = '' } = {}) {
  const c = String(candidateText || ''); if (c.length < 6) return null
  // 1) 主人这一轮是引用块，而候选几乎就是引用内容里的话
  if (looksLikeQuote(userText) && containment(c, userText) >= 0.5) return '引用块复述'
  // 2) 候选几乎就是助手说过的话（本轮或同会话之前）
  if (assistantCorpus && containment(c, assistantCorpus) >= 0.6) return '复述助手原话'
  // 3) 主人贴了长段文本（≥120 字）且候选整句基本出自这段长文本 —— 是在转述/粘贴，不是在自述
  if (String(userText || '').length >= 120 && containment(c, userText) >= 0.7) return '粘贴长文本转述'
  return null
}

// 显著性：决定要不要把这一轮存进情景记忆、要不要立刻提炼
export function salienceOf(userText, assistantText, candidates) {
  let s = 0.25
  const t = String(userText || '')
  s += Math.min(0.3, t.length / 600)
  if (candidates.length) s += Math.min(0.35, 0.12 * candidates.length)
  if (/(记住|别忘了|重要|必须|一定要|决定了|就这样|bug|报错|失败|修好|搞定)/i.test(t)) s += 0.15
  if (/(谢谢|爱你|喜欢|讨厌|生气|难过|开心)/.test(t)) s += 0.08
  return Math.min(1, Math.round(s * 100) / 100)
}

// 从一句话读出情绪天气：效价（-1 难过 ~ +1 开心）与唤醒（0 平静 ~ 1 激动），并给出中文标签。
// 只有情绪信号够强（|valence| ≥ 0.34，即至少一个明确情绪词/否定翻转）才认为「有情绪」，否则返回 null。
export function moodFromText(text, t = now()) {
  const v = valenceOf(text), a = arousalOf(text)
  if (Math.abs(v.valence) < 0.3) return null   // 单个明确情绪词 = 1/3 ≈ 0.333 就算数（原来 0.34 把单词情绪全挡在门外）
  const pos = v.valence > 0
  const s = String(text || '')
  let label
  // 先看明确情绪词（最可靠），唤醒度只在没有明确词时区分兴奋/激动
  if (pos) label = /(激动|兴奋|炸裂|燃|冲|狂喜|爽死|太爽)/.test(s) || a >= 0.72 ? '兴奋' : '开心'
  else if (/(生气|气死|火大|气炸|怒|烦死|烦透|受够|滚|垃圾|废物|可恶|混蛋)/.test(s)) label = '生气'
  else if (/(难过|伤心|想哭|哭了|失望|委屈|抑郁|绝望|心碎|痛心|沮丧|不开心|不高兴|不太开心|不太高兴)/.test(s)) label = '难过'
  else if (/(烦|头疼|头大)/.test(s)) label = '烦躁'
  else if (/(焦虑|紧张|害怕|担心|不安|慌)/.test(s)) label = '焦虑'
  else label = a >= 0.62 ? '烦躁' : '低落'
  const ttl = pos ? (a >= 0.62 ? 45 * 60e3 : 90 * 60e3) : (a >= 0.62 ? 40 * 60e3 : 80 * 60e3)   // 情绪越强持续越短？不：负面情绪留得稍久一点
  const reason = String(text || '').replace(/\s+/g, ' ').trim().slice(0, 36)
  return { valence: Math.round(v.valence * 100) / 100, arousal: a, label, reason, ttl_ms: ttl, hits: v.hits }
}

// 把一轮对话写进情景库并提炼候选记忆；返回报告
export function learn(db, { uid, ts = now(), session_id = '', user_text = '', assistant_text = '' }, { dry = false, minConf = 0.55, quiet = false, modelCandidates = null, modelEmotion } = {}) {
  const a = analyze(user_text, { role: 'user', ts })
  const b = analyze(assistant_text, { role: 'assistant', ts })
  // modelCandidates 非空 = 由小模型（主人自己找）抽取的候选，规则结果只用来算情绪；否则走规则
  const cands = (Array.isArray(modelCandidates) ? modelCandidates : [...a.candidates, ...b.candidates]).filter(c => c && c.text && (c.confidence == null || c.confidence >= minConf))
  const sal = salienceOf(user_text, assistant_text, cands)
  const report = { uid, salience: sal, valence: a.valence, added: [], reinforced: [], superseded: [], skipped: [] }
  if (dry) { report.added = cands.map(c => ({ kind: c.kind, text: c.text, trigger: c.trigger })); return report }
  const uText = redact(user_text).slice(0, 4000), aText = redact(assistant_text).slice(0, 4000)   // 令牌/密钥先脱敏再入库
  const ins = db.prepare('insert or ignore into episodes(uid,ts,session_id,user_text,assistant_text,summary,salience,valence,processed,created_at) values(?,?,?,?,?,?,?,?,0,?)')
    .run(uid, ts, session_id, uText, aText, '', sal, a.valence, now())
  const ep = db.prepare('select id from episodes where uid=?').get(uid)
  if (ins.changes > 0 && ep) { try { db.prepare('insert into episodes_fts(rowid,user_text,assistant_text) values(?,?,?)').run(ep.id, uText, aText) } catch {} }
  const touched = []   // 本轮写入或加固过的记忆 id —— 它们同出一轮对话，互为共现关系
  // 模型候选的近义去重：LLM 爱把同一段话换着说法抽成好几条；与已有活跃抽象记忆相似 ≥0.72 的只算「已记得」，不再新增
  const abstractPool = (Array.isArray(modelCandidates) && modelCandidates.length) ? db.prepare("select id,kind,text from memories where status='active' and kind not in ('event','episode','general')").all() : []
  let nearDup = 0, echo = 0
  // 引用回声语料：本轮助手回复 + 同会话最近 6 轮助手回复（主人引用旧报告/旧审查时，报告句子通常就出自这些）
  let assistantCorpus = String(assistant_text || '')
  if (session_id) { try { const prev = db.prepare('select assistant_text from episodes where session_id=? order by id desc limit 6').all(session_id); assistantCorpus += '\n' + prev.map(x => x.assistant_text || '').join('\n') } catch {} }
  for (const c of cands) {
    const er = echoReason(c.text, { userText: user_text, assistantCorpus })
    if (er) { report.skipped.push({ kind: c.kind, reason: '引用回声（' + er + '）不记：' + c.text.slice(0, 30) }); echo++; continue }
    if (abstractPool.length) {
      const dup = abstractPool.find(e => similarity(c.text, e.text) >= 0.72)
      if (dup) { report.skipped.push({ id: dup.id, kind: c.kind, reason: '近义重复不新增→#' + dup.id }); nearDup++; continue }
    }
    // 已有极相似记忆（同 kind 同 norm）→ 不新增，算强化
    const due_at = c.kind === 'intention' && !c.due_at ? inferDueAt(c.text, ts) : undefined
    const r = addMemory(db, { ...c, source: 'learning', source_ref: uid, due_at: c.due_at || due_at || undefined })
    if (r.action === 'reinforced' || r.action === 'reactivated') report.reinforced.push({ id: r.id, kind: c.kind, action: r.action })
    else if (r.action === 'superseded') report.skipped.push({ id: r.id, kind: c.kind, reason: '旧说法已被更正取代，未复活' })
    else report.added.push({ id: r.id, kind: c.kind, text: c.text, trigger: c.trigger })
    if (r.superseded && r.superseded.length) report.superseded.push(...r.superseded)
    if (r.id && !touched.includes(r.id)) touched.push(r.id)
    if (r.action === 'added' && abstractPool.length) abstractPool.push({ id: r.id, kind: c.kind, text: c.text })
  }
  if (nearDup) report.nearDup = nearDup
  if (echo) report.echo = echo
  // 共现边：同一轮里一起出现/一起被强化的记忆连起来（图检索的一等边）
  for (let i = 0; i < touched.length; i++) for (let j = i + 1; j < touched.length; j++) { linkMemories(db, touched[i], touched[j], 'co', 1); report.linked = (report.linked || 0) + 1 }
  if (ep) db.prepare('update episodes set processed=1 where id=?').run(ep.id)
  // 情绪自动生长：只读主人这轮的话（助手的话不算主人的情绪）。
  // 有小模型判断时优先用它（能读反讽/含蓄），模型明确说「没情绪」就不再退回词表；模型没给该字段（旧格式）才用词表。
  let mf = null
  if (modelEmotion !== undefined) mf = modelEmotion ? { ...modelEmotion } : null
  else mf = moodFromText(user_text, ts)
  // ts 用这一轮对话发生的时间：补录旧会话时不会把过去的情绪当成「此刻」
  if (mf && !quiet) { const m = setMood(db, { ...mf, ts }); report.mood = { id: m.id, label: mf.label, valence: mf.valence, arousal: mf.arousal } }
  return report
}
