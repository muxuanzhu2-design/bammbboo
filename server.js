// ═══════════════════════════════════════════
// AI斗蛐蛐 v0.05 - Node.js 后端
// 负责与 LLM API 通信，生成角色卡、行动选项、战斗叙述
// 程序仍然负责伤害结算、HP、胜负判定
// ═══════════════════════════════════════════

// 加载 .env 中的环境变量
require('dotenv').config();

const express = require('express');
const cors = require('cors');

const app = express();

// ---- 中间件配置 ----
app.use(cors());                       // 允许前端跨域请求
app.use(express.json());               // 解析 JSON 请求体
app.use(express.static('.'));          // 托管静态文件，方便浏览器直接访问

const PORT = process.env.PORT || 3001;
const OPENAI_API_KEY = process.env.OPENAI_API_KEY;
const OPENAI_BASE_URL = process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1';
const OPENAI_MODEL = process.env.OPENAI_MODEL || 'gpt-4o-mini';

// ---- 启动时检查 API Key ----
if (!OPENAI_API_KEY || OPENAI_API_KEY === 'sk-your-api-key-here') {
  console.warn('⚠️  未设置有效的 OPENAI_API_KEY');
  console.warn('   请复制 .env.example 为 .env 并填入你的 API Key');
  console.warn('   前端将使用本地模板作为兜底');
}

// ═══════════════════════════════════════════
// 工具函数：从 LLM 返回的文本中安全提取 JSON
// LLM 有时会在 JSON 外层包裹 markdown 代码块或额外文字
// ═══════════════════════════════════════════
function safeParseJSON(text) {
  // 1) 尝试直接解析
  try { return JSON.parse(text); } catch (_) { /* 继续 */ }

  // 2) 尝试从 ```json ... ``` 代码块中提取
  const codeBlock = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (codeBlock) {
    try { return JSON.parse(codeBlock[1].trim()); } catch (_) { /* 继续 */ }
  }

  // 3) 尝试匹配第一个完整的 JSON 对象
  const objMatch = text.match(/\{[\s\S]*\}/);
  if (objMatch) {
    try { return JSON.parse(objMatch[0]); } catch (_) { /* 继续 */ }
  }

  throw new Error('无法从 LLM 响应中解析 JSON，原始内容: ' + text.slice(0, 300));
}

// ═══════════════════════════════════════════
// 核心：调用 LLM API
// 使用原生 fetch（需要 Node.js 18+）
// ═══════════════════════════════════════════
async function callLLM(messages, temperature = 0.8, useJSONMode = false) {
  if (!OPENAI_API_KEY || OPENAI_API_KEY === 'sk-your-api-key-here') {
    throw new Error('未配置有效的 OPENAI_API_KEY，请在 .env 中设置');
  }

  const body = {
    model: OPENAI_MODEL,
    messages: messages,
    temperature: temperature,
  };

  // JSON 模式：要求 LLM 返回严格 JSON（OpenAI 专属特性）
  // 对于不支持的 API（如部分国产模型），通过 prompt 引导即可
  if (useJSONMode) {
    body.response_format = { type: 'json_object' };
  }

  const response = await fetch(`${OPENAI_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${OPENAI_API_KEY}`,
    },
    body: JSON.stringify(body),
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`LLM API 返回错误 (${response.status}): ${errorText.slice(0, 500)}`);
  }

  const data = await response.json();
  if (!data.choices || !data.choices[0] || !data.choices[0].message) {
    throw new Error('LLM API 返回格式异常: ' + JSON.stringify(data).slice(0, 300));
  }

  return data.choices[0].message.content;
}

// ═══════════════════════════════════════════
// 接口 1：生成角色卡
// POST /api/generate-character
// 输入：{ keywords: string, selectedTags: Array }
// 输出：角色卡 JSON（name, description, hp, attack, defense, creativity, stability, traits, skillHints, battleStyle）
// ═══════════════════════════════════════════
app.post('/api/generate-character', async (req, res) => {
  try {
    const { keywords, selectedTags } = req.body;

    if (!keywords || keywords.trim().length === 0) {
      return res.status(400).json({ error: '关键词不能为空' });
    }

    // ---- 组装标签上下文 ----
    let tagContext = '';
    if (selectedTags && selectedTags.length > 0) {
      tagContext = '\n\n【角色标签设定】\n';
      for (const tag of selectedTags) {
        tagContext += `- [${tag.category}] ${tag.label}`;
        if (tag.hiddenPrompt) {
          tagContext += `：${tag.hiddenPrompt}`;
        }
        tagContext += '\n';
        if (tag.battleStyle) {
          tagContext += `  战斗倾向：${tag.battleStyle}\n`;
        }
      }
    }

    // ---- 构建提示词 ----
    const systemPrompt = `你是一个创意角色设计师，为中国风"斗蛐蛐"对战游戏设计角色。
你必须严格返回 JSON 格式，不包含任何额外文字。

角色数值范围：
- hp（生命值）：40 ~ 180
- attack（攻击力）：5 ~ 55
- defense（防御力）：1 ~ 30
- creativity（创意值）：1 ~ 20（代表角色的创造力和不可预测性）
- stability（稳定值）：1 ~ 20（代表角色的心理/物理稳定性）
- battleStyle：aggressive（激进）、defensive（防守）、balanced（均衡）、tricky（诡计）之一
- traits：2~4 个角色特质词
- skillHints：2~3 个技能名称（中文，4字以内）
- description：一段 30~60 字的角色描述

角色要有趣、有记忆点，符合关键词和标签设定。`;

    const userMessage = `请为以下角色生成角色卡：

关键词：${keywords}${tagContext}

请返回如下格式的 JSON：
{
  "name": "角色名（2~4字）",
  "description": "角色描述",
  "hp": 数值,
  "attack": 数值,
  "defense": 数值,
  "creativity": 数值,
  "stability": 数值,
  "traits": ["特质1", "特质2", "特质3"],
  "skillHints": ["技能名1", "技能名2"],
  "battleStyle": "aggressive/defensive/balanced/tricky"
}`;

    const content = await callLLM([
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userMessage },
    ], 0.9, true);

    const card = safeParseJSON(content);

    // ---- 校验并修正数值范围 ----
    card.hp = Math.max(40, Math.min(180, Math.round(Number(card.hp) || 100)));
    card.attack = Math.max(5, Math.min(55, Math.round(Number(card.attack) || 20)));
    card.defense = Math.max(1, Math.min(30, Math.round(Number(card.defense) || 10)));
    card.creativity = Math.max(1, Math.min(20, Math.round(Number(card.creativity) || 10)));
    card.stability = Math.max(1, Math.min(20, Math.round(Number(card.stability) || 10)));
    card.maxHp = card.hp; // 初始满血
    card.name = String(card.name || '无名斗士').slice(0, 10);
    card.description = String(card.description || '一位神秘的斗士').slice(0, 100);
    card.traits = Array.isArray(card.traits) ? card.traits.slice(0, 4) : [];
    card.skillHints = Array.isArray(card.skillHints) ? card.skillHints.slice(0, 3) : [];
    card.battleStyle = ['aggressive', 'defensive', 'balanced', 'tricky'].includes(card.battleStyle)
      ? card.battleStyle : 'balanced';
    // 传递标签信息给前端
    card.tagLabels = (selectedTags || []).map(t => t.label);

    console.log(`✅ 生成角色: ${card.name} (HP:${card.hp} ATK:${card.attack} DEF:${card.defense})`);
    res.json(card);

  } catch (err) {
    console.error('❌ 生成角色失败:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ═══════════════════════════════════════════
// 接口 2：生成行动选项
// POST /api/generate-actions
// 输入：{ character, enemy, round, logSummary }
// 输出：包含 3 个行动选项的 JSON 数组
// type 只能是 attack / defense / special
// risk 只能是 low / medium / high
// ═══════════════════════════════════════════
app.post('/api/generate-actions', async (req, res) => {
  try {
    const { character, enemy, round, logSummary } = req.body;

    if (!character || !enemy) {
      return res.status(400).json({ error: '角色信息不完整' });
    }

    // ---- 构建提示词 ----
    const systemPrompt = `你是一个战术顾问，为"斗蛐蛐"对战中的角色设计本回合的行动选项。
你必须严格返回 JSON 格式，不包含任何额外文字。

行动类型（type）只能是：
- attack：攻击型，对敌人造成伤害
- defense：防御型，恢复自身生命并获得减伤
- special：特殊型，有独特效果（暴击概率更高或速度更快）

风险等级（risk）只能是：
- low：低风险低回报，稳定可靠
- medium：中风险，有一定不确定性
- high：高风险高回报，可能失误反噬自身

每个行动需要有创意、符合角色风格和战斗倾向。`;

    const hpPct = Math.round((character.hp / character.maxHp) * 100);
    const enemyHpPct = Math.round((enemy.hp / enemy.maxHp) * 100);

    const userMessage = `当前是第 ${round} 回合。

【我方角色】
姓名：${character.name}
描述：${character.description || ''}
HP：${character.hp}/${character.maxHp}（${hpPct}%）
攻击：${character.attack}  防御：${character.defense}
创意：${character.creativity || '?'}  稳定：${character.stability || '?'}
特质：${(character.traits || []).join('、')}
战斗风格：${character.battleStyle || 'balanced'}
标签技能提示：${(character.skillHints || []).join('、')}

【敌方角色】
姓名：${enemy.name}
描述：${enemy.description || ''}
HP：${enemy.hp}/${enemy.maxHp}（${enemyHpPct}%）
攻击：${enemy.attack}  防御：${enemy.defense}
特质：${(enemy.traits || []).join('、')}

【战况摘要】
${logSummary || '战斗刚刚开始，双方蓄势待发。'}

请为 ${character.name} 设计本回合的 3 个行动选项，返回 JSON：
{
  "actions": [
    {
      "title": "行动名称（中文，2~6字）",
      "description": "行动描述（8~20字）",
      "type": "attack/defense/special",
      "risk": "low/medium/high",
      "style": "简单形容一下这个行动的风格"
    },
    ...
  ]
}

要求：3 个行动中至少有 1 个 attack 类型，类型尽量多样化。根据角色当前 HP 和战斗风格合理设定 risk。`;

    const content = await callLLM([
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userMessage },
    ], 0.85, true);

    const data = safeParseJSON(content);
    const actions = data.actions || data;

    if (!Array.isArray(actions) || actions.length === 0) {
      throw new Error('LLM 未返回有效的行动列表');
    }

    // ---- 校验每个行动 ----
    const validActions = actions.slice(0, 3).map(a => ({
      title: String(a.title || '普通攻击').slice(0, 10),
      description: String(a.description || '标准攻击').slice(0, 30),
      type: ['attack', 'defense', 'special'].includes(a.type) ? a.type : 'attack',
      risk: ['low', 'medium', 'high'].includes(a.risk) ? a.risk : 'medium',
      style: String(a.style || '').slice(0, 20),
    }));

    console.log(`✅ 生成 ${validActions.length} 个行动选项`);
    res.json({ actions: validActions });

  } catch (err) {
    console.error('❌ 生成行动失败:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ═══════════════════════════════════════════
// 接口 3：生成战斗叙述
// POST /api/generate-narration
// 输入：{ attacker, defender, action, result }
// 输出：一段中文战斗描述
// 重要：绝对不能改变 damage、heal、HP、胜负等结算数据，只能描述结果
// ═══════════════════════════════════════════
app.post('/api/generate-narration', async (req, res) => {
  try {
    const { attacker, defender, action, result } = req.body;

    if (!attacker || !defender || !action || !result) {
      return res.status(400).json({ error: '请求参数不完整' });
    }

    // ---- 构建提示词 ----
    const systemPrompt = `你是一个热血激昂的战斗解说员，为中国风"斗蛐蛐"对战撰写战斗叙述。

【重要规则】
1. 你只能描述已经发生的战斗结果，绝对不能改变任何数值
2. 叙述要生动、有画面感，符合 ${attacker.name} 的个性和战斗风格
3. 使用中文，语言要有武侠/奇幻战斗的感觉
4. 严格控制在 60~150 字以内
5. 直接返回叙述文本，不要 JSON 包裹，不要前缀`;

    // ---- 将结算结果转为易懂的文字 ----
    let resultSummary = '';
    if (result.heal > 0) {
      resultSummary = `${attacker.name} 使用了【${action.name || action.title}】，恢复了 ${result.heal} 点生命值。`;
      if (result.gainedBlocking) {
        resultSummary += '同时进入了防御姿态（下次受到的伤害减半）。';
      }
      resultSummary += ` ${attacker.name} 剩余 HP：${Math.max(0, attacker.hp)}。`;
    } else if (result.damage > 0) {
      resultSummary = `${attacker.name} 对 ${defender.name} 使用了【${action.name || action.title}】，`;
      if (result.crit) {
        resultSummary += '打出了暴击！';
      }
      if (result.mishap) {
        resultSummary += '但出手失误，威力大打折扣……';
      }
      if (result.blocked) {
        resultSummary += `但 ${defender.name} 处于防御姿态，伤害减半。`;
      }
      resultSummary += `造成了 ${result.damage} 点伤害。`;
      if (result.selfDamage > 0) {
        resultSummary += ` ${attacker.name} 自身也受到了 ${result.selfDamage} 点反噬伤害。`;
      }
      resultSummary += ` ${defender.name} 剩余 HP：${Math.max(0, result.defenderHpAfter || defender.hp)}。`;
    } else {
      resultSummary = `${attacker.name} 使用了【${action.name || action.title}】，但未能造成有效伤害。`;
    }

    const userMessage = `请描述以下战斗场景：

【攻击方】${attacker.name}
- 战斗风格：${attacker.battleStyle || 'balanced'}
- 特质：${(attacker.traits || []).join('、')}
- 标签：${(attacker.tagLabels || []).join('、')}

【防御方】${defender.name}
- 战斗风格：${defender.battleStyle || 'balanced'}
- 特质：${(defender.traits || []).join('、')}

【行动】${action.name || action.title}（类型：${action.type || (action.isHeal ? '防御' : '攻击')}）

【结算结果】
${resultSummary}

请写一段 60~150 字的战斗叙述。`;

    const narration = await callLLM([
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userMessage },
    ], 0.9, false);

    // 清理可能的引号包裹
    const cleanNarration = narration.trim().replace(/^["'「『]|["'」』]$/g, '');

    console.log(`✅ 生成战斗叙述: ${cleanNarration.slice(0, 40)}...`);
    res.json({ narration: cleanNarration });

  } catch (err) {
    console.error('❌ 生成叙述失败:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ═══════════════════════════════════════════
// 健康检查接口
// ═══════════════════════════════════════════
app.get('/api/health', (req, res) => {
  res.json({
    status: 'ok',
    model: OPENAI_MODEL || '未配置',
    apiConfigured: !!(OPENAI_API_KEY && OPENAI_API_KEY !== 'sk-your-api-key-here'),
  });
});

// ═══════════════════════════════════════════
// 启动服务器
// ═══════════════════════════════════════════
app.listen(PORT, () => {
  console.log('');
  console.log('🦗 AI斗蛐蛐 v0.05 后端已启动');
  console.log(`   地址: http://localhost:${PORT}`);
  console.log(`   API:  http://localhost:${PORT}/api/health`);
  console.log(`   前端: http://localhost:${PORT}/index.html`);
  console.log(`   LLM:  ${OPENAI_MODEL || '未配置'} @ ${OPENAI_BASE_URL}`);
  console.log('');
});
