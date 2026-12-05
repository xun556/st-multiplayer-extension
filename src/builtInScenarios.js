export const builtInScenarios = [
  {
    id: 'skycity-urban-tales',
    title: '苍穹市：夜幕下的异闻录',
    summary: '现代都市 · 都市异能沙盒 · 4–10 人。日常逛街聚餐、追查都市怪谈或混迹地下黑市与管理局，极高自由度。',
  },
  {
    id: 'cloudtop-mansion-heirs',
    title: '云顶公馆：百亿继承人狂想曲',
    summary: '现代都市 · 豪门商战与社交修罗场 · 4–10 人。无超自然，游艇派对、商战并购、查秘辛与吃瓜飙戏全自由。',
  },
  {
    id: 'taichu-immortal-realm',
    title: '太初仙域：万宗问鼎录',
    summary: '玄幻修仙 · 开放大世界 · 4–10 人。天机仙城十年盛会，坊市捡漏、拍卖抬价、演武打擂、鬼市淘宝与野外探秘并行。',
  },
  {
    id: 'morningstar-fantasy-guild',
    title: '晨星王都：冒险者公会物语',
    summary: '经典西幻 · 剑与魔法沙盒 · 4–10 人。多种族自由人设，公会接委托、下千层地下城、混贵族舞会或暗巷倒卖情报。',
  },
  {
    id: 'qingming-sword-ruins',
    title: '青冥剑墟：问心试炼',
    summary: '东方仙侠 · 宗门秘境 · 2–8 人。三路破阵、天象异变全图广播、动态问心幻境与太虚道果抉择。',
  },
  {
    id: 'paper-river-ferry',
    title: '纸河开渡：最后一场年戏',
    summary: '民俗群像 · 6–10 人。三队在收锣前核对门牌、旧河图和渡船，商议哪几条水路能开。',
  },
  {
    id: 'qingwa-city-grain-case',
    title: '青瓦城：押印之前',
    summary: '江湖查案 · 6–10 人。三队在天亮前查车、访证人、对回单，公开复点官仓冬粮。',
  },
];

export async function loadBuiltInScenario(id) {
  if (!builtInScenarios.some((scenario) => scenario.id === id)) throw new Error('请选择内置剧本');
  const [card, book] = await Promise.all(['character', 'world'].map(async (kind) => {
    const response = await fetch(new URL(`../scenarios/${id}.${kind}.json`, import.meta.url));
    if (!response.ok) throw new Error('内置剧本资料读取失败，请检查扩展文件后重试');
    return response.json();
  }));
  return { card, book };
}
