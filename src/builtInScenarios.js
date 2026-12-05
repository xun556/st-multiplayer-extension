export const builtInScenarios = [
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
