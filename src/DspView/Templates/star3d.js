/* star3d.js —— 3D 星图渲染（星系全景 + 恒星系），基于 lib/three.min.js (r128)
 *
 * 与 app.js 解耦：create() 拿到宿主元素和几个回调，内部自管场景 / 相机 / 后处理。
 *   视图：galaxy（星系全景） / system（恒星系），切换带淡入淡出 + 镜头推拉
 *   外观：全部程序化生成，不依赖任何外部贴图（离线 file:// 也能跑）
 *     - 行星：按 themeName / type / temperature / landPercent / waterItemId 生成
 *             （熔岩裂纹、海洋与陆地、沙漠、冰盖、气巨条带、云层），受中心恒星方向光照
 *     - 恒星：米粒组织 + 临边昏暗 + 日冕；黑洞带吸积盘，中子星带两极喷流
 *     - 背景：程序化星云 + 分层星点
 *   辉光：自写多级模糊后处理（不引入 EffectComposer），HDR 半浮点渲染目标 + MSAA
 *
 * 已知取舍（数据所限，非游戏原样）：
 *   - 黑雾巢穴：只有 hiveCount，没有巢穴实体数据 → 只在恒星系视图里以红字提示数量
 *   - 戴森球：只有 layers / built / empty → 恒星系视图里画经纬线壳层，亮起的比例 = 建成度
 */
(() => {
  'use strict';

  const DEG = Math.PI / 180;
  const TAU = Math.PI * 2;
  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
  const lerp = (a, b, t) => a + (b - a) * t;
  const easeInOut = t => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
  /** 按 id 取稳定伪随机数（每颗天体一个固定种子，刷新不跳变） */
  const seeded = id => { const x = Math.sin(id * 12.9898 + 78.233) * 43758.5453; return x - Math.floor(x); };

  // ============ 尺寸体系（世界单位；轨道归一化到 46）============
  // 游戏 realRadius = radius×scale：普通行星 200×1=200，气巨 80×10=800
  const realRadius = pl => (pl.isGasGiant ? (pl.radius || 80) * 10 : (pl.radius || 200));
  // 视觉半径用 sqrt 压缩：普通行星 1.0、气巨 2.0（真实 1:4 压成 1:2，避免内圈行星互相吃掉）
  const planetRadius = pl => Math.sqrt(realRadius(pl) / 200);
  const starRadius = (lum, st) => {
    if (st.type === 'BlackHole') return 3.0;
    // 中子星：真实半径只有 ~10km，星图上远比行星小。
    // 游戏 StarData.radius 统一为 1（viewRadius=800），但视觉上中子星是个小亮点，
    // 这里取 0.75 —— 比普通行星（1.0）还小，符合观感。
    if (st.type === 'NeutronStar') return 0.75;
    if (st.type === 'WhiteDwarf') return 1.0;
    const base = 3.2 + Math.log10(Math.max(0.005, lum || 1) + 1) * 1.2;   // G≈3.56 O≈4.7
    return st.type === 'GiantStar' ? base * 2.4 : base;                  // 巨星明显更大
  };
  // 卫星在游戏里 radius 也是 200，但星图上要明显比行星小（约为普通行星的 1/4）
  const MOON_RADIUS = 0.38;
  const PLANET_SCALE = 1.5;          // 星图里的行星显示尺寸（相对真实比例放大，便于辨认）
  const ORBIT_COLOR = 0x35a6a6;
  const GALAXY_SPAN = 90;            // 星系视图：最大星距归一化到 90 单位
  const ORBIT_SPAN = 46;             // 恒星系视图：最外轨道归一化到 46 单位

  // ============ 颜色 ============
  const SPECTR_COLOR = {
    O: 0x66c8ff, B: 0x9fc0ff, A: 0xdfe8ff, F: 0xfff2d8, G: 0xffd75e, K: 0xff9d4d, M: 0xff6b3d,
  };
  const starColor = st => {
    if (st.type === 'BlackHole') return 0xd94bff;      // 紫红光球（游戏星图观感，不是黑球）
    if (st.type === 'NeutronStar') return 0x9a86ff;    // 紫蓝
    if (st.type === 'GiantStar') {                     // 巨星按光谱：M/K 橙红，B/A/O 蓝
      return (st.spectr === 'M' || st.spectr === 'K') ? 0xff6a20 : (SPECTR_COLOR[st.spectr] ?? 0xffb070);
    }
    if (st.type === 'WhiteDwarf') return 0xeaf2ff;
    return SPECTR_COLOR[st.spectr] ?? 0xdddddd;
  };
  const starTypeText = st => {
    switch (st.type) {
      case 'BlackHole': return '黑洞';
      case 'NeutronStar': return '中子星';
      case 'WhiteDwarf': return '白矮星';
      case 'GiantStar': return '巨星';
      default: return (st.spectr || '?') + '型恒星';
    }
  };

  // ============ 行星主题参数（程序化贴图用）============
  // a/b/c = 地表三档颜色（低地/平地/高地）；ocean = 液态海颜色；ice = 冰盖基础范围；
  // lava = 熔岩裂纹发光强度；cloud = 云量；atmo = 大气边缘光颜色与强度；spec = 高光
  const THEMES = {
    '熔岩':     { a: 0x1c100d, b: 0x40201a, c: 0x6a3018, lava: 1.0, atmo: [1.0, 0.38, 0.12], atmoAmt: 0.55, spec: 0.20 },
    '火山灰':   { a: 0x2b2723, b: 0x4d443c, c: 0x70655c, lava: 0.30, atmo: [0.95, 0.55, 0.30], atmoAmt: 0.40, cloud: 0.35, cloudColor: 0x7a6a5e, spec: 0.12 },
    '冰原冻土': { a: 0x8fa6b8, b: 0xc2d5e2, c: 0xeaf3f9, ice: 0.50, ocean: 0x2a5c7c, atmo: [0.60, 0.82, 1.0], atmoAmt: 0.55, cloud: 0.25, cloudColor: 0xffffff, spec: 0.55 },
    '极寒冻土': { a: 0x7c90a2, b: 0xabbfd0, c: 0xdeecf6, ice: 0.65, ocean: 0x1f4a66, atmo: [0.55, 0.76, 1.0], atmoAmt: 0.55, cloud: 0.20, cloudColor: 0xffffff, spec: 0.55 },
    '飓风石林': { a: 0x6b5b49, b: 0x8e7c64, c: 0xaa9a7a, atmo: [0.92, 0.76, 0.52], atmoAmt: 0.38, cloud: 0.55, cloudColor: 0xd9c9a9, spec: 0.18 },
    '戈壁':     { a: 0x7b6349, b: 0x9d8363, c: 0xb99d79, atmo: [0.95, 0.80, 0.56], atmoAmt: 0.32, cloud: 0.10, cloudColor: 0xe0d0b0, spec: 0.16 },
    '黑石盐滩': { a: 0x23252b, b: 0x3b3e46, c: 0x8b9099, atmo: [0.62, 0.66, 0.76], atmoAmt: 0.28, cloud: 0.05, cloudColor: 0xb0b4bc, spec: 0.40 },
    '贫瘠荒漠': { a: 0x6f5743, b: 0x907359, c: 0xa98b6b, atmo: [0.90, 0.72, 0.52], atmoAmt: 0.28, cloud: 0.05, cloudColor: 0xd8c8b0, spec: 0.12 },
    '干旱荒漠': { a: 0x8b6b45, b: 0xb18b59, c: 0xd0a971, atmo: [1.0, 0.80, 0.52], atmoAmt: 0.32, cloud: 0.05, cloudColor: 0xe8d8b8, spec: 0.18 },
    '灰烬冻土': { a: 0x4b4b4f, b: 0x6d6d71, c: 0x9b9b9f, ice: 0.30, atmo: [0.72, 0.74, 0.82], atmoAmt: 0.32, cloud: 0.30, cloudColor: 0x9c9c9c, spec: 0.22 },
    '猩红冰湖': { a: 0x7b2b2b, b: 0xa93939, c: 0xd16161, ice: 0.25, atmo: [1.0, 0.46, 0.46], atmoAmt: 0.42, cloud: 0.20, cloudColor: 0xffd2d2, spec: 0.45 },
    '橙晶荒漠': { a: 0x8b4b1b, b: 0xc16b21, c: 0xf19b3b, atmo: [1.0, 0.62, 0.22], atmoAmt: 0.48, cloud: 0.05, cloudColor: 0xffd8a8, spec: 0.55 },
    '潘多拉沼泽': { a: 0x2b3b2b, b: 0x405b3b, c: 0x6b4b7b, atmo: [0.52, 0.90, 0.72], atmoAmt: 0.52, cloud: 0.45, cloudColor: 0xc9e1d1, spec: 0.45 },
    '草原':     { a: 0x3b5b2b, b: 0x5b7b3b, c: 0x7b8b4b, ocean: 0x1b4b7b, atmo: [0.52, 0.76, 1.0], atmoAmt: 0.58, cloud: 0.40, cloudColor: 0xffffff, spec: 0.60 },
    '水世界':   { a: 0x3b5b4b, b: 0x4b6b5b, c: 0x6b8b7b, ocean: 0x14507a, atmo: [0.46, 0.72, 1.0], atmoAmt: 0.62, cloud: 0.50, cloudColor: 0xffffff, spec: 0.70 },
    '海洋丛林': { a: 0x204b2b, b: 0x306b3b, c: 0x4b8b4b, ocean: 0x11507a, atmo: [0.42, 0.80, 0.90], atmoAmt: 0.58, cloud: 0.50, cloudColor: 0xf0fff8, spec: 0.60 },
    '热带草原': { a: 0x5b6b2b, b: 0x8b8b3b, c: 0xa99b4b, ocean: 0x1b5b7b, atmo: [0.60, 0.80, 0.90], atmoAmt: 0.52, cloud: 0.35, cloudColor: 0xffffff, spec: 0.55 },
    '樱林海':   { a: 0x8b4b6b, b: 0xc16b8b, c: 0xf1a1b9, ocean: 0x2b5b8b, atmo: [1.0, 0.72, 0.86], atmoAmt: 0.58, cloud: 0.40, cloudColor: 0xfff0f5, spec: 0.60 },
    '地中海':   { a: 0x4b6b3b, b: 0x7b8b4b, c: 0xa9a171, ocean: 0x1b5b8b, atmo: [0.52, 0.76, 1.0], atmoAmt: 0.58, cloud: 0.30, cloudColor: 0xffffff, spec: 0.65 },
    '红石':     { a: 0x7b2b1b, b: 0xa9412b, c: 0xc9613b, ocean: 0x1b4b6b, atmo: [1.0, 0.56, 0.42], atmoAmt: 0.48, cloud: 0.25, cloudColor: 0xffe8e0, spec: 0.50 },
    '气态巨星': { gas: true, a: 0xa98458, b: 0xe2c292, c: 0x8a5a3a, atmo: [1.0, 0.85, 0.65], atmoAmt: 0.35 },
    '冰巨星':   { gas: true, a: 0x4a8ab0, b: 0x9bd1e1, c: 0x2a5a8a, atmo: [0.55, 0.85, 1.0], atmoAmt: 0.40 },
  };
  const THEME_FALLBACK = {
    Vocano: '熔岩', Lava: '熔岩', Ice: '冰原冻土', Desert: '戈壁', Ocean: '草原', Gas: '气态巨星',
  };
  const themeOf = pl => THEMES[pl.themeName] || THEMES[THEME_FALLBACK[pl.type]] || THEMES['戈壁'];

  // 标准正态分位数查表（把 landPercent 换算成噪声海平面阈值）
  const Z_TAB = [[0.01, -2.33], [0.05, -1.645], [0.1, -1.28], [0.2, -0.84], [0.3, -0.52], [0.4, -0.25],
                 [0.5, 0], [0.6, 0.25], [0.7, 0.52], [0.8, 0.84], [0.9, 1.28], [0.95, 1.645], [0.99, 2.33]];
  function probit(p) {
    p = clamp(p, 0.01, 0.99);
    for (let i = 1; i < Z_TAB.length; i++) {
      if (p <= Z_TAB[i][0]) {
        const [p0, z0] = Z_TAB[i - 1], [p1, z1] = Z_TAB[i];
        return lerp(z0, z1, (p - p0) / (p1 - p0));
      }
    }
    return 2.33;
  }

  // ============ GLSL 公共片段 ============
  const NOISE_GLSL = `
float hash31(vec3 p){
  p = fract(p * 0.3183099 + vec3(0.71, 0.113, 0.419));
  p *= 17.0;
  return fract(p.x * p.y * p.z * (p.x + p.y + p.z));
}
float vnoise(vec3 x){
  vec3 i = floor(x), f = fract(x);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(mix(hash31(i), hash31(i + vec3(1.0, 0.0, 0.0)), f.x),
                 mix(hash31(i + vec3(0.0, 1.0, 0.0)), hash31(i + vec3(1.0, 1.0, 0.0)), f.x), f.y),
             mix(mix(hash31(i + vec3(0.0, 0.0, 1.0)), hash31(i + vec3(1.0, 0.0, 1.0)), f.x),
                 mix(hash31(i + vec3(0.0, 1.0, 1.0)), hash31(i + vec3(1.0, 1.0, 1.0)), f.x), f.y), f.z);
}
float fbm(vec3 p){
  float a = 0.5, s = 0.0;
  for (int i = 0; i < 5; i++) { s += a * vnoise(p); p = p * 2.03 + vec3(13.1, 7.7, 3.3); a *= 0.5; }
  return s / 0.96875;
}
`;

  const WORLD_VERT = `
varying vec3 vPosL; varying vec3 vNormalW; varying vec3 vPosW;
void main(){
  vPosL = position;
  vec4 wp = modelMatrix * vec4(position, 1.0);
  vPosW = wp.xyz;
  vNormalW = normalize(mat3(modelMatrix) * normal);
  gl_Position = projectionMatrix * viewMatrix * wp;
}`;

  // ============ 行星 ============
  const PLANET_FRAG = NOISE_GLSL + `
uniform vec3 uLightPos; uniform vec3 uLightColor;
uniform vec3 uColA; uniform vec3 uColB; uniform vec3 uColC;
uniform vec3 uLiquidColor; uniform float uLiquid; uniform float uLiquidHot;
uniform float uSeaLevel; uniform float uIce; uniform float uLava; uniform float uBands;
uniform float uCloud; uniform vec3 uCloudColor;
uniform vec3 uAtmoColor; uniform float uAtmo;
uniform float uSpec; uniform float uSeed; uniform float uTime; uniform float uDim;
varying vec3 vPosL; varying vec3 vNormalW; varying vec3 vPosW;

void main(){
  vec3 p = normalize(vPosL);
  vec3 N = normalize(vNormalW);
  vec3 V = normalize(cameraPosition - vPosW);
  vec3 L = normalize(uLightPos - vPosW);
  float day = smoothstep(-0.14, 0.45, dot(N, L));
  vec3 sp = p * 2.6 + uSeed;
  float h = fbm(sp);
  float h2 = fbm(sp * 2.7 + 11.0);
  vec3 col; float spec = 0.0; vec3 emis = vec3(0.0);

  if (uBands > 0.5) {
    // 气态巨行星：纬向条带 + 湍流扰动 + 风暴斑
    float lat = p.y;
    float warp = fbm(vec3(p.x * 2.0, lat * 6.0, p.z * 2.0) + uSeed) - 0.5;
    float b1 = sin(lat * 13.0 + warp * 5.0) * 0.5 + 0.5;
    float b2 = sin(lat * 29.0 + warp * 9.0 + 1.7) * 0.5 + 0.5;
    col = mix(uColA, uColB, smoothstep(0.15, 0.85, b1));
    col = mix(col, uColC, b2 * 0.35);
    float storm = smoothstep(0.60, 0.78, fbm(p * vec3(3.0, 7.0, 3.0) + uSeed * 1.7));
    col = mix(col, uColC * 1.2, storm * 0.45);
    col *= 0.80 + 0.20 * (1.0 - abs(lat));
  } else {
    float land = smoothstep(uSeaLevel - 0.025, uSeaLevel + 0.025, h);
    vec3 ground = mix(uColA, uColB, smoothstep(0.32, 0.68, h2));
    ground = mix(ground, uColC, smoothstep(0.60, 0.88, h) * 0.85);
    float cap = 0.0;
    if (uIce > 0.001) {
      float edge = 1.0 - uIce * 0.62;
      cap = smoothstep(edge, edge + 0.16, abs(p.y) + (h2 - 0.5) * 0.34);
    }
    if (uLiquid > 0.5) {
      vec3 sea = uLiquidColor * (0.55 + 0.45 * smoothstep(0.0, uSeaLevel, h));
      sea = mix(sea * 1.45, sea, smoothstep(uSeaLevel * 0.55, uSeaLevel, h));   // 浅水提亮
      col = mix(sea, ground, land);
      spec = (1.0 - land) * uSpec;
      col += vec3(0.07) * (1.0 - abs(land * 2.0 - 1.0));                        // 海岸线
      if (uLiquidHot > 0.5) {
        float hot = 1.0 - land;
        emis += mix(vec3(1.0, 0.22, 0.02), vec3(1.0, 0.82, 0.32), hot) * hot * 2.4;
      }
    } else {
      col = ground; spec = uSpec * 0.3;
    }
    col = mix(col, vec3(0.70, 0.79, 0.90) * (0.82 + 0.32 * h2), cap);   // 冰盖带明暗纹理，不是一片死白
    spec = mix(spec, uSpec * 0.7, cap);
    if (uLava > 0.001) {
      // 裂缝：沿 fbm=0.5 等值线的细线（等值线两侧噪声差小 → 线细），外加一圈暗红余晖
      float n = fbm(sp * 2.3 + 4.0);
      float line = 1.0 - smoothstep(0.0, 0.022, abs(n - 0.5));
      float wide = 1.0 - smoothstep(0.0, 0.11, abs(n - 0.5));
      float crack = (line + wide * 0.22) * uLava;
      emis += mix(vec3(1.0, 0.20, 0.02), vec3(1.0, 0.86, 0.38), line) * crack * 2.4;
      col = mix(col, vec3(0.05, 0.03, 0.03), clamp(wide * uLava, 0.0, 1.0) * 0.55);
    }
  }
  if (uCloud > 0.001) {
    vec3 cp = p * 3.4 + vec3(uTime * 0.012, 0.0, uSeed * 2.0);
    float c1 = fbm(cp + fbm(cp * 1.7) * 0.6);
    float edge = 1.0 - uCloud * 0.72;
    float cl = smoothstep(edge, edge + 0.20, c1);
    col = mix(col, uCloudColor, cl * 0.85);
    spec *= 1.0 - cl;
  }
  vec3 H = normalize(L + V);
  float sp2 = pow(max(dot(N, H), 0.0), 42.0) * spec;
  float fill = 0.16 * max(dot(N, V), 0.0);                  // 观察方向补光：背光面也看得清地形
  vec3 lit = col * (0.05 + day * uLightColor + fill) + uLightColor * sp2 * day;
  lit += emis * (0.35 + 0.65 * (1.0 - day));            // 自发光：背光面更显眼
  float fres = pow(1.0 - max(dot(N, V), 0.0), 3.0);
  lit += uAtmoColor * fres * uAtmo * (0.12 + 0.88 * day) * 1.25;
  gl_FragColor = vec4(lit * uDim, 1.0);
}`;

  // 大气外晕：略大的反面球壳，边缘最亮、向外渐隐
  const ATMO_FRAG = `
uniform vec3 uLightPos; uniform vec3 uAtmoColor; uniform float uAtmo; uniform float uDim;
varying vec3 vNormalW; varying vec3 vPosW;
void main(){
  vec3 N = normalize(vNormalW);
  vec3 V = normalize(cameraPosition - vPosW);
  vec3 L = normalize(uLightPos - vPosW);
  float rim = pow(clamp(-dot(N, V) / 0.52, 0.0, 1.0), 2.2);
  float day = 0.18 + 0.82 * smoothstep(-0.35, 0.5, dot(N, L));
  gl_FragColor = vec4(uAtmoColor * rim * day * uAtmo * 1.15 * uDim, 1.0);
}`;

  // ============ 恒星 ============
  const STAR_VERT = `
varying vec3 vN; varying vec3 vP; varying vec3 vL;
void main(){
  vN = normalize(normalMatrix * normal);
  vL = position;
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  vP = mv.xyz;
  gl_Position = projectionMatrix * mv;
}`;
  const STAR_FRAG = NOISE_GLSL + `
uniform vec3 uColor; uniform vec3 uCore; uniform float uTime;
uniform float uNoise; uniform float uCoreEdge; uniform float uIntensity; uniform float uSeed;
varying vec3 vN; varying vec3 vP; varying vec3 vL;
void main(){
  vec3 V = normalize(-vP);
  float mu = max(dot(normalize(vN), V), 0.0);              // 1=中心 0=边缘
  vec3 d = normalize(vL);
  float g1 = fbm(d * 6.0 + vec3(uSeed, uTime * 0.06, 0.0));    // 米粒组织（缓慢翻腾）
  float g2 = fbm(d * 19.0 - vec3(0.0, uTime * 0.11, uSeed));
  float g = g1 * 0.62 + g2 * 0.38;
  vec3 col = mix(uColor, uCore, smoothstep(0.0, uCoreEdge, mu));
  col *= 0.72 + 0.56 * g * (0.4 + uNoise);
  col *= mix(0.55, 1.0, pow(mu, 0.5));                     // 临边昏暗
  col += uColor * pow(1.0 - mu, 3.0) * 0.9;                // 色球边缘
  gl_FragColor = vec4(col * uIntensity, 1.0);
}`;
  // 日冕：始终朝向相机的面片
  const CORONA_FRAG = `
uniform vec3 uColor; uniform float uTime; uniform float uIntensity; uniform float uHollow;
varying vec2 vUv;
void main(){
  vec2 q = vUv * 2.0 - 1.0;
  float r = length(q);
  if (r >= 1.0) discard;
  float g = pow(1.0 - r, 3.0);
  float ang = atan(q.y, q.x);
  float rays = 0.5 + 0.5 * sin(ang * 8.0 + uTime * 0.15) * sin(ang * 3.0 - uTime * 0.11);
  float rayAmt = pow(1.0 - r, 1.5) * 0.20 * rays;
  vec3 col = uColor * (g + rayAmt) + vec3(1.0) * pow(1.0 - r, 9.0) * 0.55;
  col *= mix(1.0, smoothstep(0.06, 0.40, r), uHollow);      // 黑洞：中心挖空，只留外晕
  gl_FragColor = vec4(col * uIntensity, 1.0);
}`;
  const UV_VERT = `varying vec2 vUv; void main(){ vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`;

  // ============ 黑洞吸积盘（3D 环面，2026-12-09 回退到真几何）============
  //
  // 关键教训：2D 公告板做不出「盘环绕球体」的立体感，会看起来像「球贴在盘上」。
  // 正确做法是真 3D：黑球 + RingGeometry 盘 + 深度测试，遮挡关系自动正确：
  //   · 斜视（黑洞3.jpg）→ 椭圆环，上下弧绕到球外侧
  //   · 侧视（黑洞2.jpg）→ 压成一条线，球把线断开
  //   · 盘的「后半」被球遮住、「前半」在球前 → 自然的环绕感
  const ACDISK3D_VERT = `
  varying vec3 vPos; varying vec3 vPosW; varying vec3 vTanW;
  void main(){
    vPos = position;
    vec4 wp = modelMatrix * vec4(position, 1.0);
    vPosW = wp.xyz;
    vec3 radial = normalize(vec3(position.xy, 0.0));
    vTanW = normalize(mat3(modelMatrix) * vec3(-radial.y, radial.x, 0.0));
    gl_Position = projectionMatrix * viewMatrix * wp;
  }`;

  const ACDISK3D_FRAG = `
  uniform sampler2D uNoise;
  uniform vec3  uCold, uMid, uHot;
  uniform float uTime, uInner, uOuter, uIntensity, uSeed, uSpeed;
  varying vec3 vPos; varying vec3 vPosW; varying vec3 vTanW;

  void main(){
    float r = length(vPos.xy);
    float t = clamp((r - uInner) / (uOuter - uInner), 0.0, 1.0);
    float ang = atan(vPos.y, vPos.x);

    // 差速旋转 + Whirl
    float rn = clamp(r / uOuter, 0.001, 1.0);
    float theta = ang + (uSpeed / pow(rn, 1.15)) * uTime + 1.6 / max(rn, 0.06);

    vec2 dir = vec2(cos(theta), sin(theta));
    float n1 = texture2D(uNoise, vec2(dir.x * 0.34 + 0.5, t * 1.7 + uSeed)).r;
    float n2 = texture2D(uNoise, vec2(dir.y * 0.70 + 0.5, t * 3.9 - uSeed * 2.0)).r;
    float n3 = texture2D(uNoise, vec2(dir.x * 1.15 + 0.5, t * 8.2 + uSeed * 3.0)).r;
    float turb = n1 * 0.50 + n2 * 0.32 + n3 * 0.18;

    // 亮度：内缘最亮、向外幂衰减
    // 但内缘不要“尖峰”式过亮（会造成 bloom 外溢，把黑球染灰）：
    // 用 smoothstep 给内缘留一个很窄的渐升，峰値区略向内收。
    float heat = pow(1.0 - t, 2.0);
    float peak = smoothstep(0.0, 0.06, t) * (1.0 - smoothstep(0.06, 0.45, t) * 0.55);
    float band = 0.25 + heat * 2.2 * peak;
    float edge = smoothstep(0.0, 0.03, t) * smoothstep(1.0, 0.72, t);
    float dens = band * edge * (0.30 + turb * 1.60);

    // 颜色：内白 → 中淡蓝 → 外深蓝
    vec3 col = mix(uHot, uMid, smoothstep(0.0, 0.35, t));
    col = mix(col, uCold, smoothstep(0.30, 0.90, t));

    // 多普勒：切向速度朝观察者的一侧更亮
    vec3 V = normalize(cameraPosition - vPosW);
    float dop = dot(normalize(vTanW), V);
    float beam = 0.75 + 0.45 * (dop * 0.5 + 0.5) + 0.30 * dop * dop * dop;

    gl_FragColor = vec4(col * dens * beam * uIntensity, 1.0);
  }`;

  // ============ 黑洞光子环（朝向相机的环形面片）============
  //
  // 为什么不用球壳：球壳在侧视时，正面片元全被黑球挡住（投影半径 < 球半径），
  // 只剩轮廓附近一条极窄的片元带 → 环会消失。而环是**屏幕空间**的现象，
  // 必须保证整圈环带都有片元覆盖。
  //
  // 所以用 RingGeometry 并每帧朝向相机：几何径向就是屏幕径向，
  // 分辨率不依赖网格细分；透视缩放仍然正确（随距离变小）。
  //
  // 形状保持**纯圆形**：试过椭圆和「草帽形」的方向调制，观感都不如圆环。
  // 真正的反曲（外缘鼓出再收回）需要几何边界，靠径向亮度渐变做不出来。
  const RING_VERT = `
  varying vec3 vPos;
  void main(){
    vPos = position;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }`;

  const RING_FRAG = `
  uniform vec3  uHot, uMid, uCold;      // 与盘同一套配色
  uniform float uIntensity, uSharpness, uTime, uSeed, uCoreR, uRingR;
  varying vec3 vPos;

  void main(){
    float r = length(vPos.xy);
    if (r < 1e-4) discard;

    // 归一化径向：球半径 = 0，环外缘 = 1
    float t = clamp((r - uCoreR) / max(uRingR - uCoreR, 1e-3), 0.0, 1.0);

    // 纯圆形环：内缘紧贴球直接满亮度，向外缓降融入盘光。
    float rise = smoothstep(0.0, 0.025, t);
    float fall = pow(1.0 - t, uSharpness);
    float band = rise * fall;

    // 外端保留尾巴，避免与盘内缘之间出现暗缝
    band *= 1.0 - smoothstep(0.88, 1.0, t) * 0.45;

    // 细腻的亮度起伏（避免像干净的几何圆）
    band *= 0.90 + 0.10 * sin(atan(vPos.y, vPos.x) * 3.0 + uSeed * 6.2831 + uTime * 0.15);

    // ---- 配色：与盘一致（内 hot → 中 mid → 外 cold）----
    vec3 col = mix(uHot, uMid, smoothstep(0.0, 0.35, t));
    col = mix(col, uCold, smoothstep(0.35, 1.0, t));

    gl_FragColor = vec4(col * band * uIntensity, 1.0);
  }`;


  // 中子星磁力线（对齐游戏 star-atmos-neu 的紫色大气）
  // 游戏取色实测：_Color1=(0.775,0.192,1.0) 紫、_Color2/3 淡紫、_Color4 近白
  // 形态：多层细环（极光/磁场线），随时间缓慢旋转，两端渐隐
  const MAG_VERT = `
  varying vec2 vUv; varying vec3 vNw; varying vec3 vPw;
  void main(){
    vUv = uv;
    vec4 wp = modelMatrix * vec4(position, 1.0);
    vPw = wp.xyz;
    vNw = normalize(mat3(modelMatrix) * normal);
    gl_Position = projectionMatrix * viewMatrix * wp;
  }`;
  const MAG_FRAG = `
  uniform vec3  uColorA;     // 外层：深紫
  uniform vec3  uColorB;     // 内层：淡紫白
  uniform float uTime;
  uniform float uIntensity;
  uniform float uSeed;
  uniform float uAlpha;
  varying vec2 vUv; varying vec3 vNw; varying vec3 vPw;
  void main(){
    // 沿线方向流动的亮度（环的 uv.x 是绕圈方向）
    float flow = 0.72 + 0.28 * sin(vUv.x * 18.0 + uTime * 1.4 + uSeed * 5.0);
    // 法线与视线越接近垂直越亮（细丝感）
    vec3 V = normalize(cameraPosition - vPw);
    float edge = 1.0 - abs(dot(normalize(vNw), V));
    float glow = pow(edge, 0.45);        // 更亮、更宽的发光
    vec3 col = mix(uColorA, uColorB, glow * 0.8);
    float a = uAlpha * glow * flow * uIntensity;
    gl_FragColor = vec4(col * a, a);
  }`;

  // 游戏参数：_Seed = seed%1024、_Multiplier = 50*(num3*num2)、
  //           _Long = (2000,2000,100*num3,5)、_BlendCtrl = (6,1,0.5,0.25*num4)
  // 这里保留锥形几何，但改成噪声驱动的弥散光束 + 长度两端软收 + 沿轴流动。
  const JET_VERT = `
  varying vec2 vUv; varying vec3 vPosW;
  void main(){
    vUv = uv;
    vec4 wp = modelMatrix * vec4(position, 1.0);
    vPosW = wp.xyz;
    gl_Position = projectionMatrix * viewMatrix * wp;
  }`;
  const JET_FRAG = `
  uniform sampler2D uNoise;
  uniform vec3  uColor;
  uniform float uTime;
  uniform float uIntensity;
  uniform float uSeed;
  varying vec2 vUv; varying vec3 vPosW;
  void main(){
    // vUv.y：0=喷口 1=远端；vUv.x：绕轴一周
    float along = vUv.y;

    // 沿轴流动的噪声（斜向拉长，模拟喷流的丝状结构）
    float flow = texture2D(uNoise, vec2(vUv.x * 3.0 + uSeed, along * 2.2 - uTime * 0.55)).r;
    float flow2 = texture2D(uNoise, vec2(vUv.x * 7.0 - uSeed, along * 5.1 - uTime * 0.95)).r;
    float turb = flow * 0.65 + flow2 * 0.35;

    // 沿轴亮度：喷口处爆发、中段平稳、远端渐隐（对应 _Long.z 与 _BlendCtrl）
    float core = smoothstep(0.0, 0.10, along) * exp(-along * 1.1);
    float tail = 1.0 - smoothstep(0.62, 1.0, along);
    float profile = core * tail;

    // 横向：中心亮、边缘虚（圆柱侧面法线近似）
    float lateral = 1.0;
    vec3 col = uColor * profile * (0.55 + turb * 1.2) * lateral * uIntensity;
    gl_FragColor = vec4(col, 1.0);
  }`;


  // ============ 轨道 ============
  // 轨道带：外缘贴轨道线；沿行星运动方向身后最亮、向前渐隐（表示行星朝向）
  const BAND_VERT = `
varying vec2 vP;
void main(){
  vP = position.xz;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}`;
  const BAND_FRAG = `
uniform vec3 uColor; uniform float uInner; uniform float uOuter; uniform float uPhase;
uniform float uBase; uniform float uTrail;
varying vec2 vP;
void main(){
  float vR = length(vP);
  float behind = mod(uPhase - atan(vP.y, vP.x), 6.2831853);   // 逐像素求角度：没有插值接缝
  float t = 1.0 - behind / 6.2831853;
  float radial = clamp((vR - uInner) / max(0.001, uOuter - uInner), 0.0, 1.0);
  float a = (uBase + uTrail * pow(t, 2.6)) * pow(radial, 1.5);
  gl_FragColor = vec4(uColor, a);
}`;

  // ============ 星点（背景星场 + 星系恒星共用）============
  const POINT_VERT = `
attribute float aSize; attribute vec3 aColor; attribute float aPhase;
uniform float uTime; uniform float uPxScale; uniform float uMinPx; uniform float uMaxPx;
varying vec3 vColor; varying float vTw;
void main(){
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  gl_Position = projectionMatrix * mv;
  float px = aSize * uPxScale / max(0.001, -mv.z);
  gl_PointSize = clamp(px, uMinPx, uMaxPx);
  vColor = aColor;
  vTw = 0.84 + 0.16 * sin(uTime * 1.6 + aPhase * 6.2831853);
}`;
  const POINT_FRAG = `
uniform float uIntensity; uniform float uSharp; uniform float uHalo;
varying vec3 vColor; varying float vTw;
void main(){
  vec2 q = gl_PointCoord * 2.0 - 1.0;
  float r = length(q);
  if (r > 1.0) discard;
  float core = exp(-r * r * uSharp);
  float halo = pow(1.0 - r, 2.6);
  vec3 col = (mix(vColor, vec3(1.0), 0.6) * core + vColor * halo * uHalo) * vTw * uIntensity;
  gl_FragColor = vec4(col, 1.0);
}`;

  // ============ 背景星云 ============
  const NEBULA_FRAG = NOISE_GLSL + `
uniform vec3 uColA; uniform vec3 uColB; uniform vec3 uColC;
varying vec3 vDir;
void main(){
  vec3 d = normalize(vDir);
  float n1 = fbm(d * 2.1 + vec3(3.1, 1.7, 5.3));
  float n2 = fbm(d * 4.7 - vec3(7.7, 2.2, 1.1));
  float n3 = fbm(d * 9.0 + vec3(1.3, 9.1, 4.4));
  float cloud = smoothstep(0.36, 0.84, n1 * 0.6 + n2 * 0.3 + n3 * 0.1);
  float band = exp(-pow(dot(d, normalize(vec3(0.25, 1.0, 0.15))) / 0.45, 2.0));   // 银道面色带
  vec3 col = uColA * cloud * (0.30 + 0.70 * band);
  col += uColB * pow(cloud, 2.5) * band * 0.55;
  col += uColC * smoothstep(0.52, 0.90, n2) * 0.22;
  gl_FragColor = vec4(col * 0.95, 1.0);
}`;
  const NEBULA_VERT = `varying vec3 vDir; void main(){ vDir = position; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`;

  // ============ 后处理：自写多级辉光 ============
  const FS_VERT = `varying vec2 vUv; void main(){ vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }`;
  const PRE_FRAG = `
uniform sampler2D tSrc; uniform vec2 uPx; uniform float uThreshold; uniform float uKnee;
varying vec2 vUv;
void main(){
  vec3 c = texture2D(tSrc, vUv).rgb * 4.0;
  c += texture2D(tSrc, vUv + uPx * vec2(-1.0, -1.0)).rgb;
  c += texture2D(tSrc, vUv + uPx * vec2( 1.0, -1.0)).rgb;
  c += texture2D(tSrc, vUv + uPx * vec2(-1.0,  1.0)).rgb;
  c += texture2D(tSrc, vUv + uPx * vec2( 1.0,  1.0)).rgb;
  c /= 8.0;
  float br = max(c.r, max(c.g, c.b));
  float soft = clamp(br - uThreshold + uKnee, 0.0, 2.0 * uKnee);
  soft = soft * soft / (4.0 * uKnee + 1e-4);
  float k = max(soft, br - uThreshold) / max(br, 1e-4);
  gl_FragColor = vec4(min(c * k, vec3(24.0)), 1.0);       // 提亮 + 限幅（防萤火虫噪点）
}`;
  const DOWN_FRAG = `
uniform sampler2D tSrc; uniform vec2 uPx;
varying vec2 vUv;
void main(){
  vec3 c = texture2D(tSrc, vUv).rgb * 4.0;
  c += texture2D(tSrc, vUv + uPx * vec2(-1.0, -1.0)).rgb;
  c += texture2D(tSrc, vUv + uPx * vec2( 1.0, -1.0)).rgb;
  c += texture2D(tSrc, vUv + uPx * vec2(-1.0,  1.0)).rgb;
  c += texture2D(tSrc, vUv + uPx * vec2( 1.0,  1.0)).rgb;
  gl_FragColor = vec4(c / 8.0, 1.0);
}`;
  const UP_FRAG = `
uniform sampler2D tSrc; uniform sampler2D tBase; uniform vec2 uPx; uniform float uMix;
varying vec2 vUv;
void main(){
  vec3 c = texture2D(tSrc, vUv).rgb * 4.0;
  c += (texture2D(tSrc, vUv + uPx * vec2(-1.0, 0.0)).rgb + texture2D(tSrc, vUv + uPx * vec2(1.0, 0.0)).rgb
      + texture2D(tSrc, vUv + uPx * vec2(0.0, -1.0)).rgb + texture2D(tSrc, vUv + uPx * vec2(0.0, 1.0)).rgb) * 2.0;
  c += texture2D(tSrc, vUv + uPx * vec2(-1.0, -1.0)).rgb + texture2D(tSrc, vUv + uPx * vec2(1.0, -1.0)).rgb
     + texture2D(tSrc, vUv + uPx * vec2(-1.0,  1.0)).rgb + texture2D(tSrc, vUv + uPx * vec2(1.0,  1.0)).rgb;
  c /= 16.0;
  gl_FragColor = vec4(texture2D(tBase, vUv).rgb + c * uMix, 1.0);
}`;
  // 输出：场景 + 辉光 → 高光软肩（0.62 以下保持原色，不动标签/线条的配色）→ 轻微暗角 + 抖动
  const OUT_FRAG = `
uniform sampler2D tScene; uniform sampler2D tBloom; uniform float uBloom; uniform float uVignette; uniform vec2 uPx;
varying vec2 vUv;
vec3 shoulder(vec3 c){
  float m = max(c.r, max(c.g, c.b));
  if (m <= 0.62) return c;
  float k = (0.62 + 0.38 * (1.0 - exp(-(m - 0.62) / 0.38))) / m;
  return c * k;
}
float h21(vec2 p){ return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }
void main(){
  vec3 c = texture2D(tScene, vUv).rgb + texture2D(tBloom, vUv).rgb * uBloom;
  c = shoulder(c);
  vec2 d = vUv - 0.5;
  c *= 1.0 - uVignette * dot(d, d) * 1.5;
  c += (h21(vUv * uPx) - 0.5) / 255.0;
  gl_FragColor = vec4(c, 1.0);
}`;

  function createComposer(renderer) {
    const gl = renderer.getContext();
    const gl2 = renderer.capabilities.isWebGL2;
    const hdr = !!(gl2 ? (gl.getExtension('EXT_color_buffer_float') || gl.getExtension('EXT_color_buffer_half_float'))
                       : gl.getExtension('EXT_color_buffer_half_float'));
    const type = hdr ? THREE.HalfFloatType : THREE.UnsignedByteType;
    const LEVELS = 5;
    let sceneRT = null, downs = [], ups = [];
    let msaa = gl2 ? 4 : 0;

    const tri = new THREE.BufferGeometry();
    tri.setAttribute('position', new THREE.BufferAttribute(new Float32Array([-1, -1, 0, 3, -1, 0, -1, 3, 0]), 3));
    tri.setAttribute('uv', new THREE.BufferAttribute(new Float32Array([0, 0, 2, 0, 0, 2]), 2));
    const quad = new THREE.Mesh(tri, null);
    quad.frustumCulled = false;
    const qScene = new THREE.Scene();
    qScene.add(quad);
    const qCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    const mk = (frag, uniforms) => new THREE.ShaderMaterial({
      uniforms, vertexShader: FS_VERT, fragmentShader: frag, depthTest: false, depthWrite: false,
    });
    const mPre = mk(PRE_FRAG, { tSrc: { value: null }, uPx: { value: new THREE.Vector2() }, uThreshold: { value: 0.95 }, uKnee: { value: 0.20 } });
    const mDown = mk(DOWN_FRAG, { tSrc: { value: null }, uPx: { value: new THREE.Vector2() } });
    const mUp = mk(UP_FRAG, { tSrc: { value: null }, tBase: { value: null }, uPx: { value: new THREE.Vector2() }, uMix: { value: 0.9 } });
    const mOut = mk(OUT_FRAG, { tScene: { value: null }, tBloom: { value: null }, uBloom: { value: 0.55 }, uVignette: { value: 0.30 }, uPx: { value: new THREE.Vector2() } });

    const newRT = (w, h, depth, samples) => {
      const Ctor = samples ? THREE.WebGLMultisampleRenderTarget : THREE.WebGLRenderTarget;
      const rt = new Ctor(w, h, {
        type, format: THREE.RGBAFormat, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter,
        depthBuffer: !!depth, stencilBuffer: false,
      });
      if (samples) rt.samples = samples;
      return rt;
    };

    function setSize(w, h) {
      [sceneRT, ...downs, ...ups].forEach(r => r && r.dispose());
      downs = []; ups = [];
      sceneRT = newRT(w, h, true, msaa);
      // 渲染目标是否真的可用（个别驱动不支持 MSAA + 半浮点）
      renderer.setRenderTarget(sceneRT);
      renderer.clear();
      const ok = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
      renderer.setRenderTarget(null);
      if (!ok && msaa) { msaa = 0; sceneRT.dispose(); sceneRT = newRT(w, h, true, 0); }
      let cw = w, ch = h;
      for (let i = 0; i < LEVELS; i++) {
        cw = Math.max(2, cw >> 1); ch = Math.max(2, ch >> 1);
        downs.push(newRT(cw, ch, false, 0));
        if (i < LEVELS - 1) ups.push(newRT(cw, ch, false, 0));
      }
      mOut.uniforms.uPx.value.set(w, h);
    }

    function blit(mat, target) {
      quad.material = mat;
      renderer.setRenderTarget(target);
      renderer.render(qScene, qCam);
    }

    function render(scene, camera) {
      renderer.setRenderTarget(sceneRT);
      renderer.clear();
      renderer.render(scene, camera);
      mPre.uniforms.tSrc.value = sceneRT.texture;
      mPre.uniforms.uPx.value.set(1 / sceneRT.width, 1 / sceneRT.height);
      blit(mPre, downs[0]);
      for (let i = 1; i < LEVELS; i++) {
        mDown.uniforms.tSrc.value = downs[i - 1].texture;
        mDown.uniforms.uPx.value.set(1 / downs[i - 1].width, 1 / downs[i - 1].height);
        blit(mDown, downs[i]);
      }
      let src = downs[LEVELS - 1];
      for (let i = LEVELS - 2; i >= 0; i--) {
        mUp.uniforms.tSrc.value = src.texture;
        mUp.uniforms.tBase.value = downs[i].texture;
        mUp.uniforms.uPx.value.set(1 / src.width, 1 / src.height);
        blit(mUp, ups[i]);
        src = ups[i];
      }
      mOut.uniforms.tScene.value = sceneRT.texture;
      mOut.uniforms.tBloom.value = src.texture;
      blit(mOut, null);
    }

    return {
      render, setSize, hdr,
      get msaa() { return msaa; },
      dropMsaa() { if (!msaa) return false; msaa = 0; return true; },
      get bloom() { return mOut.uniforms.uBloom; },
    };
  }

  // ============ 画布贴图（标记环）============
  const texCache = new Map();

  // ============ 游戏吸积盘噪声贴图（acdisk-0..4）============
  // 从 resources.assets 导出的 512×512 灰度湍流（水平条纹）。
  // 游戏里由 Universe/Black Hole Acdisk 的 _AcdiskTex 采样，
  // 这里预加载成 THREE.Texture 供 4 层盘共用。
  // 异步加载：未就绪前 addStarBody 会跳过盘层，加载完再重建当前恒星系。
  const acdiskTextures = [];
  let acdiskReady = false;

  // 兜底：1×1 中性灰纹理。shader 里 uNoise 不能为 null（sampler2D 未绑定会崩），
  // 贴图未就绪时用它代替，视觉效果退化为无湍流的纯渐变，但不会报错。
  function makeFallbackTex() {
    const c = document.createElement('canvas');
    c.width = c.height = 2;
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#808080';
    ctx.fillRect(0, 0, 2, 2);
    const t = new THREE.CanvasTexture(c);
    t.wrapS = t.wrapT = THREE.RepeatWrapping;
    return t;
  }
  const fallbackNoise = makeFallbackTex();

  function getAcdiskTex(i) {
    return acdiskTextures[i] || acdiskTextures[0] || fallbackNoise;
  }

  function loadAcdiskTextures(onReady) {
    const total = 5;
    let done = 0;
    const loader = new THREE.TextureLoader();
    for (let i = 0; i < total; i++) {
      loader.load(`lib/textures/acdisk-${i}.png`, tex => {
        tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
        tex.minFilter = THREE.LinearFilter;
        tex.generateMipmaps = false;
        acdiskTextures[i] = tex;
        if (++done === total) {
          acdiskReady = true;
          if (onReady) onReady();
        }
      }, undefined, () => {          // 加载失败：计数也要推进，否则永远不 ready
        if (++done === total) {
          acdiskReady = true;
          if (onReady) onReady();
        }
      });
    }
  }
  function markerTexture(kind) {
    if (texCache.has(kind)) return texCache.get(kind);
    const S = 128, c = document.createElement('canvas');
    c.width = c.height = S;
    const ctx = c.getContext('2d');
    const cx = S / 2, cy = S / 2;
    ctx.strokeStyle = '#fff'; ctx.fillStyle = '#fff'; ctx.lineCap = 'round';
    if (kind === 'ring') {
      ctx.lineWidth = 5; ctx.beginPath(); ctx.arc(cx, cy, 50, 0, TAU); ctx.stroke();
    } else if (kind === 'double') {
      ctx.lineWidth = 4; ctx.beginPath(); ctx.arc(cx, cy, 54, 0, TAU); ctx.stroke();
      ctx.lineWidth = 2.5; ctx.beginPath(); ctx.arc(cx, cy, 41, 0, TAU); ctx.stroke();
    } else if (kind === 'diamond') {         // 已发现的宇宙讯息：实心菱形
      ctx.beginPath();
      ctx.moveTo(cx, cy - 52); ctx.lineTo(cx + 40, cy);
      ctx.lineTo(cx, cy + 52); ctx.lineTo(cx - 40, cy);
      ctx.closePath(); ctx.fill();
    } else if (kind === 'bracket') {         // 选中框：四段弧 + 四个刻度
      ctx.lineWidth = 5;
      for (let i = 0; i < 4; i++) {
        const a0 = i * Math.PI / 2 + 0.30;
        ctx.beginPath(); ctx.arc(cx, cy, 50, a0, a0 + Math.PI / 2 - 0.60); ctx.stroke();
      }
      ctx.lineWidth = 3;
      for (let i = 0; i < 4; i++) {
        const a = i * Math.PI / 2;
        ctx.beginPath();
        ctx.moveTo(cx + Math.cos(a) * 40, cy + Math.sin(a) * 40);
        ctx.lineTo(cx + Math.cos(a) * 60, cy + Math.sin(a) * 60);
        ctx.stroke();
      }
    }
    const tex = new THREE.CanvasTexture(c);
    tex.minFilter = THREE.LinearFilter;
    texCache.set(kind, tex);
    return tex;
  }

  /**
   * 文字标签：无底框，只靠暗色描边保证可读（贴近游戏观感）；固定屏幕尺寸。
   * sub = 第二行小字（恒星系里用来显示巢穴数）；anchorBottom = 以底边中点为锚，向上生长。
   */
  function makeLabel(text, { color = '#dfe6f0', size = 34, H = 0.026, weight = 600, sub = '', subColor = '#ff5a48', anchorBottom = false } = {}) {
    const c = document.createElement('canvas');
    const font = `${weight} ${size}px "Microsoft YaHei", "Segoe UI", sans-serif`;
    const subFont = `600 ${Math.round(size * 0.72)}px "Microsoft YaHei", "Segoe UI", sans-serif`;
    let ctx = c.getContext('2d');
    ctx.font = font;
    const w1 = ctx.measureText(text).width;
    ctx.font = subFont;
    const w2 = sub ? ctx.measureText(sub).width : 0;
    const lineH = Math.ceil(size * 1.45);
    c.width = Math.ceil(Math.max(w1, w2)) + 24;
    c.height = sub ? lineH * 2 : Math.ceil(size * 1.6);
    ctx = c.getContext('2d');
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'center';
    ctx.shadowColor = 'rgba(0,0,0,0.95)';
    ctx.shadowBlur = 8;
    const draw = (t, f, col, y) => {
      ctx.font = f; ctx.fillStyle = col;
      ctx.fillText(t, c.width / 2, y);
      ctx.fillText(t, c.width / 2, y);         // 叠两次，描边更实
    };
    if (sub) {
      draw(text, font, color, lineH * 0.5);
      draw(sub, subFont, subColor, lineH * 1.5);
    } else {
      draw(text, font, color, c.height / 2);
    }
    ctx.shadowBlur = 0;
    const tex = new THREE.CanvasTexture(c);
    tex.minFilter = THREE.LinearFilter;
    tex.generateMipmaps = false;
    const spr = new THREE.Sprite(new THREE.SpriteMaterial({
      map: tex, transparent: true, depthWrite: false, depthTest: false, sizeAttenuation: false,
      color: new THREE.Color(0.8, 0.8, 0.8),      // 压在辉光阈值以下：文字只靠描边，不参与泛光
    }));
    const hTotal = H * (c.height / (size * 1.6));      // 多行时按行数放大，保证字号一致
    spr.scale.set((c.width / c.height) * hTotal, hTotal, 1);
    if (anchorBottom) spr.center.set(0.5, 0);
    spr.renderOrder = 20;
    return spr;
  }

  // ============ 主入口 ============
  function create(opts) {
    const { host, getGalaxy, getRows, onPickPlanet, onEnterStar } = opts;

    [...host.querySelectorAll('canvas')].forEach(c => c.remove());
    const G = getGalaxy();

    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(50, 1, 0.1, 6000);
    const renderer = new THREE.WebGLRenderer({ antialias: false, alpha: false, powerPreference: 'high-performance' });
    let pixelRatio = Math.min(window.devicePixelRatio || 1, 2);
    renderer.setPixelRatio(pixelRatio);
    renderer.setClearColor(0x000000, 1);
    host.appendChild(renderer.domElement);
    const canvas = renderer.domElement;

    const controls = new THREE.OrbitControls(camera, canvas);
    controls.enableDamping = true;
    controls.dampingFactor = 0.08;
    controls.maxDistance = 2500;

    const composer = createComposer(renderer);
    const uTime = { value: 0 };
    const uPxScale = { value: 1 };
    const tmpV2 = new THREE.Vector2();
    const projV = new THREE.Vector3();

    const fadeEl = document.createElement('div');
    fadeEl.className = 'fade3d';
    host.appendChild(fadeEl);
    const tooltip = document.createElement('div');
    tooltip.id = 'tooltip3d';
    host.appendChild(tooltip);

    // ---- 状态 ----
    let view = 'galaxy';
    let currentStar = null;
    let groupGalaxy = null, groupSystem = null;
    let galaxyPicks = [];              // 星系全景可拾取对象（恒星）
    let systemPicks = [];              // 当前恒星系可拾取对象（行星 / 卫星）
    let pickList = [];                 // = 当前视图的拾取列表
    let billboards = [];               // 需要朝向相机的面片
    let spinners = [];                 // 自转天体：{ obj, speed }
    let bhRings = [];                  // 黑洞光子环：每帧朝向相机
    let galaxyLabels = [];             // 星系视图的恒星名标签（每帧做屏幕空间避让）
    let groupCosmic = null;            // 宇宙讯息标记组
    let cosmicMarkers = [];            // { id, discovered, spr, pulse, label }
    let cosmicMode = 'off';            // 'off' | 'undiscovered' | 'all'
    let systemLabels = [];             // 恒星系视图的标签（同样避让）
    let labelAnchors = [];             // 恒星系标签锚点：每帧按屏幕尺寸贴在天体上方/下方
    let hoverStarId = null;            // 悬停的恒星：它的标签强制显示
    let viewW = 1, viewH = 1;
    let selectedPid = null;
    let focusPid = null;               // 进入恒星系时指定聚焦的行星（选中框兜底）
    let selectedStarId = null;         // 已废弃：恒星不再画选中圈（保留字段仅供旧调用点传参，不再读取）
    // ---- 运动（公转 / 自转）----
    let bodies = [];                   // 恒星系里会动的天体：{ pl, pos, mesh, shell, q, R, ang, phase0, period, rotPeriod, locked, parent, orbit, trail }
    const bodyById = {};               // planetId → body
    let simTime = 0;                   // 游戏内时间（秒）= 现实时间 × timeScale
    let timeScale = 20;                // 时间倍率（1 现实秒 = 20 游戏秒；可在工具栏切换）
    let followBody = null;             // 镜头跟随的天体（聚焦某颗行星时）
    const followPrev = new THREE.Vector3();
    let hover = null;
    let camAnim = null;
    let galaxyCam = null;              // 离开星系视图时记住机位，返回时恢复
    const hoverRing = makeMarker('ring', 0xffffff);
    hoverRing.material.opacity = 0.55;
    scene.add(hoverRing);
    hoverRing.visible = false;

    function makeMarker(kind, color) {
      const spr = new THREE.Sprite(new THREE.SpriteMaterial({
        map: markerTexture(kind), color, transparent: true, depthWrite: false, depthTest: false,
        blending: THREE.AdditiveBlending,
      }));
      spr.renderOrder = 15;
      return spr;
    }

    // ---- 背景 ----
    const nebula = new THREE.Mesh(
      new THREE.SphereGeometry(1, 48, 32),
      new THREE.ShaderMaterial({
        uniforms: {
          uColA: { value: new THREE.Color(0x1c3d63) },
          uColB: { value: new THREE.Color(0x4b2c6e) },
          uColC: { value: new THREE.Color(0x0f4d4d) },
        },
        vertexShader: NEBULA_VERT, fragmentShader: NEBULA_FRAG,
        side: THREE.BackSide, depthWrite: false, depthTest: false,
      }));
    nebula.scale.setScalar(3000);
    nebula.renderOrder = -10;
    nebula.frustumCulled = false;
    scene.add(nebula);

    function makePoints(n, gen, { minPx, maxPx, sharp, halo, intensity }) {
      const pos = new Float32Array(n * 3), col = new Float32Array(n * 3);
      const size = new Float32Array(n), phase = new Float32Array(n);
      for (let i = 0; i < n; i++) {
        const d = gen(i);
        pos.set(d.pos, i * 3); col.set(d.color, i * 3);
        size[i] = d.size; phase[i] = Math.random();
      }
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
      geo.setAttribute('aColor', new THREE.BufferAttribute(col, 3));
      geo.setAttribute('aSize', new THREE.BufferAttribute(size, 1));
      geo.setAttribute('aPhase', new THREE.BufferAttribute(phase, 1));
      const mat = new THREE.ShaderMaterial({
        uniforms: {
          uTime, uPxScale, uIntensity: { value: intensity }, uSharp: { value: sharp }, uHalo: { value: halo },
          uMinPx: { value: minPx }, uMaxPx: { value: maxPx },
        },
        vertexShader: POINT_VERT, fragmentShader: POINT_FRAG,
        transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
      });
      const pts = new THREE.Points(geo, mat);
      pts.frustumCulled = false;
      pts.userData.minPx = minPx; pts.userData.maxPx = maxPx;
      return pts;
    }

    const bgStars = makePoints(9000, () => {
      const r = 900 + Math.random() * 1600;
      const th = Math.random() * TAU, ph = Math.acos(2 * Math.random() - 1);
      const tint = Math.random();
      const col = tint < 0.6 ? [0.72, 0.82, 1.0] : tint < 0.85 ? [1.0, 0.93, 0.82] : [1.0, 0.78, 0.66];
      const b = 0.35 + Math.pow(Math.random(), 3) * 1.25;
      return {
        pos: [r * Math.sin(ph) * Math.cos(th), r * Math.cos(ph), r * Math.sin(ph) * Math.sin(th)],
        size: 1.6 + Math.pow(Math.random(), 4) * 3.6,
        color: [col[0] * b, col[1] * b, col[2] * b],
      };
    }, { minPx: 1.3, maxPx: 6, sharp: 9, halo: 0.4, intensity: 1.15 });
    scene.add(bgStars);

    // ---- 星系全景 ----
    function buildGalaxy() {
      groupGalaxy = new THREE.Group();
      const maxD = Math.max(1, ...G.stars.map(s => (s.position ? Math.hypot(s.position.x, s.position.y, s.position.z) : 0)));
      const k = GALAXY_SPAN / maxD;
      const birth = G.stars[0];
      const rows = getRows();

      const starPts = makePoints(G.stars.length, i => {
        const st = G.stars[i];
        const sp = st.position || { x: 0, y: 0, z: 0 };
        const lum = Math.max(0.005, st.luminosity || 1);
        const gs = 1.2 + Math.pow(lum, 0.3) * 2.6;      // 亮星≈7.2、G型≈3.8、暗星≈1.7
        const c = new THREE.Color(starColor(st));
        const boost = st.type === 'GiantStar' ? 1.5 : st.type === 'NeutronStar' || st.type === 'WhiteDwarf' ? 1.35 : 1.0;
        return {
          pos: [sp.x * k, sp.y * k, sp.z * k],
          size: gs * (st.type === 'BlackHole' ? 0.8 : 1.0),
          color: [c.r * boost, c.g * boost, c.b * boost],
        };
      }, { minPx: 5, maxPx: 90, sharp: 55, halo: 0.75, intensity: 1.5 });
      groupGalaxy.add(starPts);

      G.stars.forEach(st => {
        const sp = st.position || { x: 0, y: 0, z: 0 };
        const p = new THREE.Vector3(sp.x * k, sp.y * k, sp.z * k);
        const lum = Math.max(0.005, st.luminosity || 1);
        const gs = 1.2 + Math.pow(lum, 0.3) * 2.6;
        galaxyPicks.push({ kind: 'star', data: st, pos: p, radius: gs * 0.55 });

        // 总视图不再画任何状态环（已建/有规划的蓝绿圈、戴森球的青双环都按要求去掉，太干扰视线）；
        // 状态改由恒星名标签的颜色体现（已建偏绿），戴森球在进入恒星系后以壳层示意
        const starRows = rows.filter(r => r.starNo === st.id);
        const built = starRows.some(r => r.built);

        // 恒星名：全部建标签，按优先级做屏幕空间避让（见 declutterLabels）
        const isBirth = st.id === birth.id;
        const spr = makeLabel(st.name, {
          color: isBirth ? '#ffffff' : built ? '#9fe3b8' : '#7f8da0',
          size: isBirth ? 34 : 26, H: isBirth ? 0.024 : 0.018,
        });
        spr.position.copy(p).add(new THREE.Vector3(0, gs * 0.75 + 1.0, 0));
        groupGalaxy.add(spr);
        galaxyLabels.push({
          spr, starId: st.id, prio: isBirth ? 0 : built ? 1 : st.dyson ? 2 : 3,
          aspect: spr.scale.x / spr.scale.y, H: spr.scale.y,
        });
      });
      galaxyLabels.sort((a, b) => a.prio - b.prio);

      scene.add(groupGalaxy);
      const bp = new THREE.Vector3(birth.position.x * k, birth.position.y * k, birth.position.z * k);
      camera.position.copy(bp.clone().add(new THREE.Vector3(70, 90, 110)));
      controls.target.copy(bp);
      controls.update();
      galaxyCam = { pos: camera.position.clone(), tgt: controls.target.clone() };

      buildCosmicMarkers(k);
    }

    // ---- 宇宙讯息标记（星图上叠加，可三态开关）----
    // 坐标量纲：CosmicMessageProto.Position 是 uPosition；恒星 position 是 ly。
    // 换算 1 ly = 2,400,000 u，再乘星图的 k（ly -> 场景单位）。
    function buildCosmicMarkers(starK) {
      groupCosmic = new THREE.Group();
      groupCosmic.name = 'cosmic';
      groupCosmic.visible = false;
      scene.add(groupCosmic);
      cosmicMarkers = [];
      const C = window.COSMIC;
      if (!C || !C.items) return;
      const U = C.uPerLightYear || 2400000;
      const kc = starK / U;                 // u -> 场景单位
      const ringTex = markerTexture('ring');
      const diamondTex = markerTexture('diamond');

      C.items.forEach(it => {
        const [ux, uy, uz] = it.pos;
        const p = new THREE.Vector3(ux * kc, uy * kc, uz * kc);
        const color = it.discovered ? 0x6b7786 : 0xff4fd8;

        const spr = new THREE.Sprite(new THREE.SpriteMaterial({
          map: it.discovered ? diamondTex : ringTex,
          color, transparent: true, depthWrite: false, depthTest: false,
          blending: THREE.AdditiveBlending, opacity: it.discovered ? 0.55 : 0.95,
        }));
        const s = it.discovered ? 3.0 : 5.0;
        spr.scale.set(s, s, 1);
        spr.position.copy(p);
        spr.renderOrder = 6;
        groupCosmic.add(spr);

        // 未发现：外圈脉冲环，方便在密集星场里辨认
        let pulse = null;
        if (!it.discovered) {
          pulse = new THREE.Sprite(new THREE.SpriteMaterial({
            map: ringTex, color: 0x63f0ff, transparent: true, depthWrite: false, depthTest: false,
            blending: THREE.AdditiveBlending, opacity: 0.8,
          }));
          pulse.position.copy(p);
          pulse.renderOrder = 5;
          groupCosmic.add(pulse);
        }

        // 标签：只在未发现时显示外观名（已发现的暗淡些）
        const spr2 = makeLabel(it.doodad || ('讯息 ' + it.id), {
          color: it.discovered ? '#7f8da0' : '#ffb3ef',
          size: 24, H: 0.02,
        });
        spr2.position.copy(p).add(new THREE.Vector3(0, 3.2, 0));
        spr2.renderOrder = 7;
        groupCosmic.add(spr2);

        cosmicMarkers.push({
          id: it.id, discovered: !!it.discovered, spr, pulse, label: spr2,
          baseScale: s, baseLabelH: 0.02,
        });
      });

      applyCosmicMode();
      window.__COSMIC_GROUP__ = groupCosmic;   // 调试/回归用：验证三态开关
    }

    // mode: 'off' | 'undiscovered' | 'all'
    function setCosmicMode(mode) {
      cosmicMode = mode || 'off';
      applyCosmicMode();
    }

    function applyCosmicMode() {
      if (!groupCosmic) return;
      // 宇宙讯息只画在星系视图（星图）上；进入恒星系视图要隐藏，回来再恢复
      groupCosmic.visible = cosmicMode !== 'off' && view === 'galaxy';
      cosmicMarkers.forEach(m => {
        const show = cosmicMode === 'all' || (cosmicMode === 'undiscovered' && !m.discovered);
        m.spr.visible = show;
        if (m.pulse) m.pulse.visible = show;
        m.label.visible = show;
      });
    }

    // ---- 恒星系 ----
    function makePlanetMaterial(pl, lightColor) {
      const th = themeOf(pl);
      const seed = seeded(pl.id) * 50;
      const gas = !!th.gas;
      const isLavaSea = pl.themeName === '熔岩';
      const hasLiquid = !gas && (isLavaSea || pl.waterItemId === 1000 || pl.waterItemId === 1116);
      const land = clamp(pl.landPercent ?? 1, 0.01, 0.99);
      const seaLevel = 0.5 - 0.15 * probit(land);
      const cold = clamp(-(pl.temperature ?? 0), -1, 1);
      const ice = gas || isLavaSea ? 0 : clamp((th.ice || 0) + cold * 0.30, 0, 0.72);
      const liquidColor = isLavaSea ? 0x5a1404
        : pl.waterItemId === 1116 ? 0x8f8a1e            // 硫酸海
        : (th.ocean ?? 0x1a4a7a);
      const dim = pl.scanned ? 1.0 : 0.62;              // 未探索：整体压暗
      const atmo = th.atmo || [0.7, 0.8, 1.0];
      return {
        mat: new THREE.ShaderMaterial({
          uniforms: {
            uLightPos: { value: new THREE.Vector3(0, 0, 0) },
            uLightColor: { value: lightColor.clone() },
            uColA: { value: new THREE.Color(th.a) }, uColB: { value: new THREE.Color(th.b) }, uColC: { value: new THREE.Color(th.c) },
            uLiquidColor: { value: new THREE.Color(liquidColor) },
            uLiquid: { value: hasLiquid ? 1 : 0 },
            uLiquidHot: { value: isLavaSea ? 1 : 0 },
            uSeaLevel: { value: seaLevel },
            uIce: { value: ice },
            uLava: { value: gas ? 0 : (th.lava || 0) },
            uBands: { value: gas ? 1 : 0 },
            uCloud: { value: gas ? 0 : (th.cloud || 0) },
            uCloudColor: { value: new THREE.Color(th.cloudColor ?? 0xffffff) },
            uAtmoColor: { value: new THREE.Color(atmo[0], atmo[1], atmo[2]) },
            uAtmo: { value: th.atmoAmt ?? 0.3 },
            uSpec: { value: th.spec ?? 0.2 },
            uSeed: { value: seed },
            uTime, uDim: { value: dim },
          },
          vertexShader: WORLD_VERT, fragmentShader: PLANET_FRAG,
        }),
        atmo, atmoAmt: th.atmoAmt ?? 0.3, dim,
      };
    }

    function addPlanetMesh(group, pl, st, radius, pos, lightColor, seg = 48) {
      const { mat, atmo, atmoAmt, dim } = makePlanetMaterial(pl, lightColor);
      const geo = new THREE.SphereGeometry(1, seg, Math.round(seg * 0.66));
      const mesh = new THREE.Mesh(geo, mat);
      mesh.scale.setScalar(radius);
      mesh.position.copy(pos);
      // 自转轴倾角：优先用数据里的 obliquity（度）；没有就按奇观兜底。
      // 自转本身由 body 按 rotationPeriod 驱动（见 updateBody），这里只定轴向。
      const sing = pl.singularities || [];
      mesh.rotation.order = 'ZYX';          // 先绕本地 Y 自转、再绕 Z 倾斜，轴才不会跟着进动
      mesh.rotation.z = Number.isFinite(pl.obliquity) ? pl.obliquity * DEG
        : (sing.includes('横躺自转') ? Math.PI / 2 : (seeded(pl.id + 7) - 0.5) * 0.5);
      group.add(mesh);

      let shell = null;
      if (atmoAmt > 0.05) {
        shell = new THREE.Mesh(geo, new THREE.ShaderMaterial({
          uniforms: {
            uLightPos: { value: new THREE.Vector3(0, 0, 0) },
            uAtmoColor: { value: new THREE.Color(atmo[0], atmo[1], atmo[2]) },
            uAtmo: { value: atmoAmt }, uDim: { value: dim },
          },
          vertexShader: WORLD_VERT, fragmentShader: ATMO_FRAG,
          side: THREE.BackSide, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
        }));
        shell.scale.setScalar(radius * 1.16);
        shell.position.copy(pos);
        group.add(shell);
      }
      // pos 与 body 共享同一个 Vector3：天体运动时拾取/标签/选中框自动跟随
      systemPicks.push({ kind: 'planet', data: pl, pos, radius, star: st, mesh });
      return { mesh, shell };
    }

    /**
     * 轨道：细线（行星处最亮）+ 很淡的渐隐环带（表示行星运动方向）。
     * 几何按 center = 原点烘焙，整体放进一个 Group；行星公转时每帧把 Group 摆到轨道中心
     * （卫星的轨道中心是母行星，会跟着母行星一起动），并更新线顶点色与环带相位。
     */
    function addOrbit(group, R, q, phase, center, widthK = 1) {
      const g = new THREE.Group();
      g.position.copy(center);
      const N = 256;
      const pos = new Float32Array(N * 3), col = new Float32Array(N * 3);
      const c = new THREE.Color(ORBIT_COLOR);
      for (let i = 0; i < N; i++) {
        const a = i / N * TAU;
        const v = new THREE.Vector3(Math.cos(a) * R, 0, Math.sin(a) * R).applyQuaternion(q);
        pos[i * 3] = v.x; pos[i * 3 + 1] = v.y; pos[i * 3 + 2] = v.z;
        const behind = (((phase - a) % TAU) + TAU) % TAU;
        const k = 0.30 + 0.70 * Math.pow(1 - behind / TAU, 2.4);
        col[i * 3] = c.r * k; col[i * 3 + 1] = c.g * k; col[i * 3 + 2] = c.b * k;
      }
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
      geo.setAttribute('color', new THREE.BufferAttribute(col, 3));
      const line = new THREE.LineLoop(geo, new THREE.LineBasicMaterial({
        vertexColors: true, transparent: true, opacity: 0.9, depthWrite: false, blending: THREE.AdditiveBlending,
      }));
      g.add(line);

      const w = (0.05 * R + 0.25) * widthK;
      const inner = Math.max(0.2, R - w);
      const bandGeo = new THREE.RingGeometry(inner, R, 256, 1);
      bandGeo.rotateX(-Math.PI / 2);
      const band = new THREE.Mesh(bandGeo, new THREE.ShaderMaterial({
        uniforms: {
          uColor: { value: new THREE.Color(ORBIT_COLOR) },
          uInner: { value: inner }, uOuter: { value: R }, uPhase: { value: phase },
          uBase: { value: 0.035 }, uTrail: { value: 0.22 },
        },
        vertexShader: BAND_VERT, fragmentShader: BAND_FRAG,
        transparent: true, side: THREE.DoubleSide, depthWrite: false, blending: THREE.AdditiveBlending,
      }));
      band.quaternion.copy(q);
      g.add(band);
      group.add(g);
      return { g, line, band, N, c };
    }

    /** 行星身后的短亮弧（运动方向提示）；顶点每帧按当前相位重算 */
    function addTrail(orbitGroup, R, phase, q, color, spanDeg = 46) {
      const SEG = 40, span = spanDeg * DEG;
      const pos = new Float32Array((SEG + 1) * 3), col = new Float32Array((SEG + 1) * 3);
      const c = new THREE.Color(color);
      for (let i = 0; i <= SEG; i++) {
        const a = phase - span * (i / SEG);
        const v = new THREE.Vector3(Math.cos(a) * R, 0, Math.sin(a) * R).applyQuaternion(q);
        pos[i * 3] = v.x; pos[i * 3 + 1] = v.y; pos[i * 3 + 2] = v.z;
        const k = Math.pow(1 - i / SEG, 1.4) * 1.5;
        col[i * 3] = c.r * k; col[i * 3 + 1] = c.g * k; col[i * 3 + 2] = c.b * k;
      }
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
      geo.setAttribute('color', new THREE.BufferAttribute(col, 3));
      const line = new THREE.Line(geo, new THREE.LineBasicMaterial({
        vertexColors: true, transparent: true, opacity: 0.95, depthWrite: false, blending: THREE.AdditiveBlending,
      }));
      orbitGroup.add(line);
      return { line, SEG, span };
    }

    // ---- 运动：公转 / 自转 ----
    const _mv = new THREE.Vector3();
    /** 公转周期（秒）。数据里有 orbitalPeriod（enrich / merge 写入）；老数据兜底用开普勒第三定律估算 */
    function orbitalPeriodOf(pl, st) {
      if (pl.orbitalPeriod > 0) return pl.orbitalPeriod;
      if (pl.orbitAround > 0 || !st) return 0;                 // 卫星缺母行星质量，无法估算 → 不动
      const a = pl.orbit?.radius || 0, M = st.mass || 1;
      return a > 0 ? Math.sqrt(39.4784176043574 * a * a * a / (1.35385519905204E-06 * M)) : 0;
    }

    function updateBody(b) {
      if (b.period > 0) b.ang = b.phase0 + (simTime / b.period) * TAU;
      _mv.set(Math.cos(b.ang) * b.R, 0, Math.sin(b.ang) * b.R).applyQuaternion(b.q);
      if (b.parent) b.pos.copy(b.parent.pos).add(_mv); else b.pos.copy(_mv);
      b.mesh.position.copy(b.pos);
      if (b.shell) b.shell.position.copy(b.pos);
      if (!b.locked && b.rotPeriod) b.mesh.rotation.y = (simTime / b.rotPeriod) * TAU;   // 负周期 = 反向自转

      // 轨道：线顶点色（行星处最亮）+ 环带相位
      const o = b.orbit;
      o.band.material.uniforms.uPhase.value = b.ang;
      const col = o.line.geometry.attributes.color;
      for (let i = 0; i < o.N; i++) {
        const a = i / o.N * TAU;
        const behind = (((b.ang - a) % TAU) + TAU) % TAU;
        const k = 0.30 + 0.70 * Math.pow(1 - behind / TAU, 2.4);
        col.setXYZ(i, o.c.r * k, o.c.g * k, o.c.b * k);
      }
      col.needsUpdate = true;

      // 身后亮弧
      if (b.trail) {
        const t = b.trail, p = t.line.geometry.attributes.position;
        for (let i = 0; i <= t.SEG; i++) {
          const a = b.ang - t.span * (i / t.SEG);
          _mv.set(Math.cos(a) * b.R, 0, Math.sin(a) * b.R).applyQuaternion(b.q);
          p.setXYZ(i, _mv.x, _mv.y, _mv.z);
        }
        p.needsUpdate = true;
      }
      // 卫星的轨道组跟着母行星走
      if (b.parent) o.g.position.copy(b.parent.pos);
    }

    const PLANET_TINT = pl => {
      const th = themeOf(pl);
      const c = new THREE.Color(th.gas ? th.b : (th.ocean ?? th.b));
      return c.lerp(new THREE.Color(1, 1, 1), 0.35);     // 轨迹线提亮，暗色主题也看得见
    };

    function addCorona(group, color, size, intensity, hollow = false) {
      const mesh = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.ShaderMaterial({
        uniforms: {
          uColor: { value: new THREE.Color(color) }, uTime, uIntensity: { value: intensity },
          uHollow: { value: hollow ? 1 : 0 },
        },
        vertexShader: UV_VERT, fragmentShader: CORONA_FRAG,
        transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
      }));
      mesh.scale.set(size, size, 1);
      group.add(mesh);
      billboards.push(mesh);
      return mesh;
    }

    function addStarBody(group, st, sr) {
      const color = starColor(st);
      if (st.type === 'BlackHole') {
        // 黑洞：真 3D 吸积盘 + 屏幕空间光子环
        //   · 纯黑球体（事件视界）
        //   · 光子环：朝向相机的环形面片，紧贴球轮廓向外渐隐
        //   · 吸积盘：真实 3D 环面，倾角固定 —— 相机绕行时自然出现
        //     「斜看是椭圆、侧看是线」，这是**真 3D 透视**，不是 2D 扭曲
        //   · 盘与球的前后遮挡由深度测试自动完成 → 盘会“绕过”球体，
        //     这正是黑洞2/3.jpg 里看到的环绕感
        const R = sr;
        const g = new THREE.Group();
        const diskNormal = new THREE.Vector3(0.30, 0.90, -0.32).normalize();
        const diskQuat = new THREE.Quaternion().setFromUnitVectors(
          new THREE.Vector3(0, 0, 1), diskNormal
        );

        // 球体：纯黑（事件视界）。
        // 半径 1.25R；光子环内缘正好贴在这个半径上，不会露出黑缝。
        const core = new THREE.Mesh(
          new THREE.SphereGeometry(R * 1.25, 48, 32),
          new THREE.MeshBasicMaterial({ color: 0x040206 })
        );
        core.renderOrder = 1;
        g.add(core);

        // 光子环：朝向相机的环形面片，从球面（1.25R）延伸到盘内缘（1.80R）。
        // 两端都与相邻结构数值衔接（向内贴球、向外贴盘），不会出现黑缝。
        const RING_OUTER = 1.80;
        const ring = new THREE.Mesh(
          new THREE.RingGeometry(R * 1.25, R * RING_OUTER, 128, 8),
          new THREE.ShaderMaterial({
            uniforms: {
              // 与盘完全同一套配色，衔接处没有色相跳变
              uHot:      { value: new THREE.Color(0xeaf6ff) },
              uMid:      { value: new THREE.Color(0x6ea8ff) },
              uCold:     { value: new THREE.Color(0x16226e) },
              uIntensity:{ value: 2.1 },
              uSharpness:{ value: 1.15 },                          // 越小环越宽
              uCoreR:    { value: R * 1.25 },                      // 球半径（世界单位）
              uRingR:    { value: R * RING_OUTER },                // 环外缘（世界单位）
              uTime,
              uSeed:     { value: seeded(st.id) * 0.73 },
            },
            vertexShader: RING_VERT, fragmentShader: RING_FRAG,
            // 关深度：环是发光体，应盖在球上；且它是屏幕空间现象，
            // 不该被 3D 深度关系切掉。
            transparent: true, depthWrite: false, depthTest: false,
            side: THREE.DoubleSide, blending: THREE.AdditiveBlending,
          })
        );
        ring.renderOrder = 3;
        g.add(ring);
        bhRings.push(ring);            // 每帧朝向相机（屏幕空间现象）

        // 盘：双层环（内亮外淡），真实 3D 环面。
        // 内缘 1.80R：就是光子环的外缘，两者数值衔接、不留黑缝。
        // uIntensity 控制在 1.0 以下：盘的峰值亮度一旦远超 bloom 阈值（0.95），
        // 多级模糊会把它晕染到整个黑球上，球心就发灰了。
        const LAYERS = [
          { inner: 1.80, outer: 3.8, mult: 0.62, tex: 1, speed: 0.45, seed: 0.0 },
          { inner: 1.76, outer: 7.2, mult: 0.30, tex: 2, speed: 0.26, seed: 1.7 },
        ];
        for (const L of LAYERS) {
          const mat = new THREE.ShaderMaterial({
            uniforms: {
              uNoise: { value: getAcdiskTex(L.tex) },
              uCold:  { value: new THREE.Color(0x16226e) },
              uMid:   { value: new THREE.Color(0x6ea8ff) },
              uHot:   { value: new THREE.Color(0xeaf6ff) },
              uTime,
              uIntensity: { value: L.mult },
              uSeed:  { value: seeded(st.id) * 0.73 + L.seed },
              uInner: { value: R * L.inner },
              uOuter: { value: R * L.outer },
              uSpeed: { value: L.speed },
            },
            vertexShader: ACDISK3D_VERT, fragmentShader: ACDISK3D_FRAG,
            transparent: true, side: THREE.DoubleSide, depthWrite: false,
            blending: THREE.AdditiveBlending,
          });
          const disk = new THREE.Mesh(
            new THREE.RingGeometry(R * L.inner, R * L.outer, 220, 6), mat
          );
          disk.quaternion.copy(diskQuat);
          disk.renderOrder = 2;
          g.add(disk);
        }
        group.add(g);
        return;
      }
      const giant = st.type === 'GiantStar';
      const mat = new THREE.ShaderMaterial({
        uniforms: {
          uColor: { value: new THREE.Color(color) },
          uCore: { value: new THREE.Color(0xfffdf2) },
          uTime, uNoise: { value: giant ? 0.75 : 0.15 },
          uCoreEdge: { value: giant ? 0.45 : 0.80 },
          uIntensity: { value: st.type === 'NeutronStar' || st.type === 'WhiteDwarf' ? 2.6 : 1.9 },
          uSeed: { value: seeded(st.id) * 20 },
        },
        vertexShader: STAR_VERT, fragmentShader: STAR_FRAG,
      });
      group.add(new THREE.Mesh(new THREE.SphereGeometry(sr, 64, 40), mat));
      addCorona(group, color, sr * (giant ? 9 : 11), giant ? 0.75 : 0.85);

      if (st.type === 'NeutronStar') {
        // 对齐游戏 NeutronStarHandler：stream mesh + noise 驱动的双极喷流。
        // 游戏参数：_Seed = seed%1024、_Multiplier = 50*(num3*num2)、
        //           _Long = (2000,2000,100*num3,5)、_BlendCtrl = (6,1,0.5,0.25*num4)
        // 这里用圆锥几何 + 噪声 shader 复刻（两端软收 + 沿轴流动 + 丝状结构）。
        // 喷流用**绝对长度**（不按 sr 缩放）：中子星本体很小，
        // 但喷流在游戏里贯穿整个视野。按 sr 缩放会随半径一起缩水。
        // 90 是半长 45，在默认相机距离（~126）下足够延伸到画面外。
        const len = 90;
        const jetTex = getAcdiskTex(1);
        const seed = (st.seed || st.id) % 1024;
        const mat = new THREE.ShaderMaterial({
          uniforms: {
            uNoise: { value: jetTex },
            uColor: { value: new THREE.Color(0x8ceaff) },   // 青白（对齐中子星2.jpg 的喷流色）
            uTime,
            uIntensity: { value: 3.2 },
            uSeed: { value: seed * 0.37 },
          },
          vertexShader: JET_VERT, fragmentShader: JET_FRAG,
          transparent: true, depthWrite: false, side: THREE.DoubleSide,
          blending: THREE.AdditiveBlending,
        });
        // 磁轴父组：喷流与磁力线**共用同一个坐标系**，保证方向一致。
        // 之前两边各自 rotation.set 一份，视觉上就错开了。
        const magAxis = new THREE.Group();
        magAxis.rotation.set(0.25, 0, 0.85);          // 磁轴倾角
        group.add(magAxis);
        spinners.push({ obj: magAxis, speed: 0.35 });   // 整体极慢进动

        const jets = new THREE.Group();
        for (const dir of [1, -1]) {
          // 细长光束：半径 0.12，远端略收（注：太细会变成 1px 虚线，
          // 参考图里喷流仍是一束有宽度的光）
          const geo = new THREE.CylinderGeometry(0.12, 0.035, len, 20, 24, true);
          geo.translate(0, sr * 1.02 + len / 2, 0);   // 从星体表面外开始
          const jet = new THREE.Mesh(geo, mat);
          if (dir < 0) jet.rotation.x = Math.PI;
          jets.add(jet);
        }
        magAxis.add(jets);                             // 挂在磁轴下，自动跟随

        // ---- 紫色磁力线（偶极磁场，与游戏 star-atmos-neu 的紫色大气对应）----
        // 关键：这不是「绕星的圆环」，而是磁铁那种从 N 极出来、绕一圈回 S 极的弧线。
        // 偶极磁场线方程（球坐标）：r(θ) = L·sin²θ，θ 从磁轴算起；
        // 对给定 L 沿 θ 走一遍就得到一条水滴形弧线。
        // 粗细与行星轨道线同级（很细），尺寸上限独立于喷流长度。
        const magGroup = new THREE.Group();             // 挂在 magAxis 下，与喷流同轴
        const maxL = 30;                               // 磁力线最大尺度（独立于喷流）
        const lineW = 0.045;                           // 细线（与行星轨道同级）
        // 场线分布要「随机错开」，不能固定几瓣完全对称（游戏实拍就是这样）。
        // 用 seed 驱动一个确定性伪随机（同一种子每次结果一致）。
        const rnd = (n) => {
          const x = Math.sin(seed * 12.9898 + n * 78.233) * 43758.5453;
          return x - Math.floor(x);
        };
        // 每条场线 = 一个不同的 L + 不同的绕轴角度 + 不同的倾角
        const LINES = [];
        for (let i = 0; i < 16; i++) {
          LINES.push({
            frac: 0.28 + rnd(i) * 0.68,          // 尺度：0.28 ~ 0.96（大小不一）
            azim: rnd(i + 100) * Math.PI * 2,     // 绕磁轴的方位角：随机
            tilt: (rnd(i + 200) - 0.5) * 0.55,    // 相对磁轴的倾斜：±16°
          });
        }
        for (let li = 0; li < LINES.length; li++) {
          const cfg = LINES[li];
          const L = maxL * cfg.frac;
          // 生成一条完整偶极场线：θ 从 ~0 到 π（两端收敛到极点）
          const pts = [];
          const N = 96;
          for (let i = 0; i <= N; i++) {
            const th = 0.06 + (Math.PI - 0.12) * (i / N);   // 避开奇点
            const rr = L * Math.sin(th) * Math.sin(th);
            // 极轴 = y；极角 θ 从 +y 转到 -y
            const y = rr * Math.cos(th);
            const rho = rr * Math.sin(th);
            pts.push(new THREE.Vector3(rho, y, 0));
          }
          const curve = new THREE.CatmullRomCurve3(pts);
          const geo = new THREE.TubeGeometry(curve, 96, lineW, 8, false);
          const magMat = new THREE.ShaderMaterial({
            uniforms: {
              uColorA: { value: new THREE.Color(0x4a2ae0) },
              uColorB: { value: new THREE.Color(0xd8b6ff) },
              uTime,
              uIntensity: { value: 2.0 },
              uSeed: { value: seed * 0.11 + cfg.frac },
              uAlpha: { value: 0.28 + cfg.frac * 0.5 },
            },
            vertexShader: MAG_VERT, fragmentShader: MAG_FRAG,
            transparent: true, depthWrite: false, side: THREE.DoubleSide,
            blending: THREE.AdditiveBlending,
          });
          // 单条：各自随机方位角 + 小倾斜（不再是固定几瓣）
          const m = new THREE.Mesh(geo, magMat);
          m.rotation.y = cfg.azim;
          m.rotation.z = cfg.tilt;
          magGroup.add(m);
        }
        magAxis.add(magGroup);
        spinners.push({ obj: magGroup, speed: 0.12 });   // 绕磁轴自转
      }
    }

    /** 戴森球示意：按层数画经纬线壳层，点亮比例 = built/(built+empty)。形状非游戏原样，仅表示进度 */
    function addDyson(group, st, sr, innerOrbitR) {
      const d = st.dyson;
      if (!d || !d.layers) return;
      const total = (d.built || 0) + (d.empty || 0);
      let frac = total > 0 ? (d.built || 0) / total : (d.done ? 1 : 0);
      if (d.building) frac = Math.max(frac, 0.04);
      const r0 = clamp(Math.min(sr * 3.0, innerOrbitR * 0.55), sr * 1.8, sr * 4.5);
      const on = new THREE.Color(0x7fe6ff).multiplyScalar(1.5);
      const off = new THREE.Color(0x16323c);
      const pos = [], col = [];
      const SEG = 72;
      const pushSeg = (a, b, c) => { pos.push(a.x, a.y, a.z, b.x, b.y, b.z); col.push(c.r, c.g, c.b, c.r, c.g, c.b); };
      for (let li = 0; li < d.layers; li++) {
        const r = r0 * (1 + li * 0.14);
        const tilt = (seeded(st.id + li) - 0.5) * 0.5;
        const q = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0.3).normalize(), tilt);
        for (let k = -3; k <= 3; k++) {          // 纬线
          const lat = k * 22 * DEG, y = Math.sin(lat) * r, rr = Math.cos(lat) * r;
          const start = Math.floor(seeded(st.id * 31 + li * 7 + k + 99) * SEG);
          const lit = Math.round(SEG * frac);
          for (let i = 0; i < SEG; i++) {
            if (i % 2) continue;                 // 未建成部分画成虚线
            const a0 = (start + i) / SEG * TAU, a1 = (start + i + 1) / SEG * TAU;
            pushSeg(new THREE.Vector3(Math.cos(a0) * rr, y, Math.sin(a0) * rr).applyQuaternion(q),
                    new THREE.Vector3(Math.cos(a1) * rr, y, Math.sin(a1) * rr).applyQuaternion(q),
                    i < lit ? on : off);
          }
        }
        for (let k = 0; k < 8; k++) {            // 经线
          const lon = k / 8 * TAU;
          const start = Math.floor(seeded(st.id * 17 + li * 13 + k + 5) * SEG);
          const lit = Math.round(SEG * frac);
          for (let i = 0; i < SEG; i++) {
            if (i % 2) continue;
            const a0 = (start + i) / SEG * TAU, a1 = (start + i + 1) / SEG * TAU;
            const p0 = new THREE.Vector3(Math.cos(lon) * Math.cos(a0), Math.sin(a0), Math.sin(lon) * Math.cos(a0)).multiplyScalar(r).applyQuaternion(q);
            const p1 = new THREE.Vector3(Math.cos(lon) * Math.cos(a1), Math.sin(a1), Math.sin(lon) * Math.cos(a1)).multiplyScalar(r).applyQuaternion(q);
            pushSeg(p0, p1, i < lit ? on : off);
          }
        }
      }
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(pos), 3));
      geo.setAttribute('color', new THREE.BufferAttribute(new Float32Array(col), 3));
      group.add(new THREE.LineSegments(geo, new THREE.LineBasicMaterial({
        vertexColors: true, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
      })));
    }

    function buildSystem(st) {
      const group = new THREE.Group();
      systemLabels = [];
      labelAnchors = [];
      const pushLabel = (spr, prio, base, radius, dir) => {
        systemLabels.push({ spr, prio, aspect: spr.scale.x / spr.scale.y, H: spr.scale.y, starId: null });
        labelAnchors.push({ spr, base, radius, dir });      // base 不 clone：与天体共享引用，天体运动时标签跟着走
      };
      const rows = getRows();
      const lum = Math.max(0.005, st.luminosity || 1);
      const sr = starRadius(lum, st);
      const sColor = new THREE.Color(starColor(st));
      const lightColor = new THREE.Color(1, 1, 1).lerp(sColor, 0.35);   // 恒星色温轻微染色

      addStarBody(group, st, sr);
      const sunLabel = makeLabel(st.name, {
        color: '#ffffff', size: 44, H: 0.028, anchorBottom: true,
        sub: st.hiveCount ? `◆ 巢穴 ${st.hiveCount}` : '',      // 巢穴只在恒星系里提示（无实体数据）
      });
      group.add(sunLabel);
      pushLabel(sunLabel, -1, new THREE.Vector3(0, 0, 0), sr, 1);

      const maxOrbit = Math.max(1, ...st.planets.map(p => (p.orbit ? p.orbit.radius : 1)));
      const planetPos = {}, planetQ = {};
      let innerR = Infinity, maxExtent = 0;

      st.planets.forEach(pl => {
        if (!pl.orbit || pl.orbitAround > 0) return;   // 卫星不绕恒星，单独画（见下）
        const pr = planetRadius(pl) * PLANET_SCALE;
        // 轨道距离开方压缩（外圈更密，与游戏星图观感一致），再套恒星下限
        const Rn = Math.sqrt(pl.orbit.radius / maxOrbit) * ORBIT_SPAN;
        const R = Math.max(Rn, sr * 1.5 + pr);
        innerR = Math.min(innerR, R);
        maxExtent = Math.max(maxExtent, R);
        const inc = (pl.orbit.inclination || 0) * DEG;
        const lon = (pl.orbit.longitude || 0) * DEG;
        const phase = (pl.orbit.phase || 0) * DEG;
        // 轨道平面（与 DSP runtimeOrbitRotation 同序：AngleAxis(lon, up) * AngleAxis(inc, forward)）
        const q = new THREE.Quaternion()
          .multiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), lon))
          .multiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), inc));

        const base = new THREE.Vector3(Math.cos(phase) * R, 0, Math.sin(phase) * R).applyQuaternion(q);
        const orbit = addOrbit(group, R, q, phase, new THREE.Vector3());
        const { mesh, shell } = addPlanetMesh(group, pl, st, pr, base, lightColor);
        const trail = addTrail(orbit.g, R, phase, q, PLANET_TINT(pl));
        planetPos[pl.id] = base;
        planetQ[pl.id] = q;
        const sing = pl.singularities || [];
        const body = {
          pl, pos: base, mesh, shell, q, R, ang: phase, phase0: phase,
          period: orbitalPeriodOf(pl, st), rotPeriod: pl.rotationPeriod || 0,
          locked: sing.some(x => x.includes('潮汐锁定')), parent: null, orbit, trail,
        };
        bodies.push(body); bodyById[pl.id] = body;

        const lbl = makeLabel(pl.name, { color: pl.scanned ? '#dfe6f0' : '#7c8798', size: 32, H: 0.026 });
        group.add(lbl);
        pushLabel(lbl, 0, base, pr, 1);

        const rr = rows.find(x => x.pl.id === pl.id);
        if (rr && rr.planText) {
          const pl2 = makeLabel(rr.planText, { color: rr.built ? '#37c46b' : '#4aa3ff', size: 26, H: 0.021 });
          group.add(pl2);
          pushLabel(pl2, 1, base, pr, -1);
        }
      });

      // 卫星（orbitAround > 0）：每颗卫星有自己独立的轨道
      //   - 母体：orbitAround 匹配的是母行星的 number（不是 id 尾号），且母体自己必须绕恒星
      //     见 DspCore48/PlanetGen.cs：orbitAround == planets[i].number && planets[i].orbitAround == 0
      //     所以卫星永远只绕行星，不存在"卫星的卫星"；卫星的 number 与行星的 number 会重号，必须排除卫星
      //   - 轨道半径：同一母天体的卫星按 orbit.radius 升序依次往外排（保证轨道互不重合）
      //   - 轨道面：用卫星自己的 inclination / longitude，而不是母行星的
      const parentOf = new Map(st.planets.filter(p => !p.orbitAround).map(p => [p.number, p]));
      const slotByParent = {};
      const moons = st.planets.filter(p => p.orbitAround)
        .sort((a, b) => (a.orbit?.radius || 0) - (b.orbit?.radius || 0));
      moons.forEach(pl => {
        const parentPl = parentOf.get(pl.orbitAround);
        const parent = parentPl && planetPos[parentPl.id];
        if (!parent) return;                                   // 找不到母行星（数据异常）就跳过
        const parentR = planetRadius(parentPl) * PLANET_SCALE;
        const slot = slotByParent[parentPl.id] = (slotByParent[parentPl.id] ?? -1) + 1;
        const r2 = Math.max(parentR * 1.75, 2.0) + slot * Math.max(parentR * 1.1, 1.25);
        const inc = (pl.orbit?.inclination || 0) * DEG;
        const lon = (pl.orbit?.longitude || 0) * DEG;
        const ang = (pl.orbit?.phase || 0) * DEG;
        const qm = new THREE.Quaternion()
          .multiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), lon))
          .multiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), inc));
        const parentBody = bodyById[parentPl.id];
        const off = new THREE.Vector3(Math.cos(ang) * r2, 0, Math.sin(ang) * r2).applyQuaternion(qm);
        const orbit = addOrbit(group, r2, qm, ang, parent, 0.8);     // 轨道组每帧摆到母行星位置
        maxExtent = Math.max(maxExtent, parent.length() + r2);
        const pos = parent.clone().add(off);
        const { mesh, shell } = addPlanetMesh(group, pl, st, MOON_RADIUS, pos, lightColor, 24);
        const sing = pl.singularities || [];
        const body = {
          pl, pos, mesh, shell, q: qm, R: r2, ang, phase0: ang,
          period: orbitalPeriodOf(pl, null), rotPeriod: pl.rotationPeriod || 0,
          locked: sing.some(x => x.includes('潮汐锁定')), parent: parentBody, orbit, trail: null,
        };
        bodies.push(body); bodyById[pl.id] = body;
        const lbl = makeLabel(pl.name, { color: pl.scanned ? '#dfe6f0' : '#7c8798', size: 26, H: 0.021 });
        group.add(lbl);
        pushLabel(lbl, 2, pos, MOON_RADIUS, 1);
        const rr = rows.find(x => x.pl.id === pl.id);
        if (rr && rr.planText) {
          const pl2 = makeLabel(rr.planText, { color: rr.built ? '#37c46b' : '#4aa3ff', size: 24, H: 0.019 });
          group.add(pl2);
          pushLabel(pl2, 3, pos, MOON_RADIUS, -1);
        }
      });

      systemLabels.sort((a, b) => a.prio - b.prio);
      addDyson(group, st, sr, isFinite(innerR) ? innerR : ORBIT_SPAN);
      // 中子星：喷流很长，但**不参与 maxExtent**。
      // 参与会把相机推得很远，喷流反而显得短（而且会形成互相追赶的循环）。
      // 让它自然延伸到画面外——游戏里也是这样。
      if (st.type === 'NeutronStar') maxExtent = Math.max(maxExtent, sr * 6);
      else if (st.type === 'BlackHole') maxExtent = Math.max(maxExtent, sr * 11);
      group.userData.maxR = maxExtent;
      group.userData.starR = sr;
      return group;
    }

    function clearSystem() {
      if (!groupSystem) return;
      scene.remove(groupSystem);
      groupSystem.traverse(o => {
        if (o.geometry) o.geometry.dispose();
        if (o.material) {
          const mats = Array.isArray(o.material) ? o.material : [o.material];
          mats.forEach(m => { if (m.map) m.map.dispose(); m.dispose(); });   // 标签贴图是每颗星独有的，直接释放
        }
      });
      groupSystem = null;
    }

    // ---- 视图切换 ----
    function resetTransient() {
      billboards = [];
      spinners = [];
      bhRings = [];
      bodies = [];
      for (const k in bodyById) delete bodyById[k];
      followBody = null;
      labelAnchors = [];
      hover = null;
      hoverStarId = null;
      hoverRing.visible = false;
      tooltip.style.display = 'none';
    }

    function fadeThrough(fn) {
      fadeEl.classList.add('on');
      setTimeout(() => {
        try { fn(); } finally { fadeEl.classList.remove('on'); }
      }, 190);
    }

    function showGalaxy() {
      if (view === 'galaxy') return;
      fadeThrough(() => {
        clearSystem();
        resetTransient();
        view = 'galaxy';
        currentStar = null;
        focusPid = null;
        groupGalaxy.visible = true;
        applyCosmicMode();          // 回到星系视图 → 恢复宇宙讯息标记
        pickList = galaxyPicks;
        const cam = galaxyCam || { pos: new THREE.Vector3(70, 90, 110), tgt: new THREE.Vector3() };
        camera.position.copy(cam.pos);
        controls.target.copy(cam.tgt);
        controls.minDistance = 5;
        controls.update();
        applySelection();
      });
    }

    function showSystem(starId, highlightPid, selectStar) {
      const st = G.stars.find(s => s.id === starId);
      if (!st) return;
      if (view === 'galaxy') galaxyCam = { pos: camera.position.clone(), tgt: controls.target.clone() };
      fadeThrough(() => {
        clearSystem();
        resetTransient();
        groupGalaxy.visible = false;
        view = 'system';
        applyCosmicMode();          // 恒星系视图 → 隐藏宇宙讯息标记（只在星系视图显示）
        currentStar = st;
        focusPid = highlightPid || null;
        selectedStarId = selectStar ? starId : null;
        systemPicks = [];
        groupSystem = buildSystem(st);
        pickList = systemPicks;
        scene.add(groupSystem);
        try { renderer.compile(groupSystem, camera); } catch (e) { /* 预编译失败不影响渲染 */ }
        const camDist = clamp((groupSystem.userData.maxR || ORBIT_SPAN) * 2.75, 42, 150);
        const toPos = new THREE.Vector3(0, camDist * 0.85, camDist * 0.55);
        const toTgt = new THREE.Vector3(0, 0, 0);
        followBody = null;
        if (highlightPid) {
          const hit = systemPicks.find(p => p.kind === 'planet' && p.data.id === highlightPid);
          if (hit) {
            followBody = bodyById[highlightPid] || null;
            if (followBody) followPrev.copy(followBody.pos);
            // 聚焦到指定行星：镜头拉近并以它为中心
            const dist = Math.max(11, hit.radius * 11);
            toTgt.copy(hit.pos);
            toPos.copy(hit.pos).addScaledVector(focusDir(hit.pos, hit.data.id, dist, groupSystem.userData.starR), dist);
          }
        }
        camera.position.copy(toPos).multiplyScalar(1.22);   // 从稍远处推近
        controls.target.copy(toTgt);
        controls.minDistance = 2;
        controls.update();
        fly(toPos, toTgt, 750);
        applySelection();
      });
    }

    // ---- 镜头 ----
    /** 线段 ab 到点 c 的最近距离（判断视线是否被别的天体挡住） */
    function segPointDist(a, b, c) {
      const ab = b.clone().sub(a);
      const t = clamp(c.clone().sub(a).dot(ab) / Math.max(1e-6, ab.lengthSq()), 0, 1);
      return a.clone().addScaledVector(ab, t).distanceTo(c);
    }

    /**
     * 聚焦某颗行星时的镜头方向：以向阳侧为主（能看到晨昏线），并在几个候选方向里
     * 选第一个不与其它天体（母行星 / 恒星 / 其它卫星）重叠、视线不被遮挡的。
     */
    function focusDir(pos, selfId, dist, starR) {
      const toStar = pos.clone().negate().normalize();
      const side = new THREE.Vector3(0, 1, 0).cross(toStar).normalize();
      const up = new THREE.Vector3(0, 1, 0);
      const cands = [[0.72, 0.48, 0.38], [0.72, -0.48, 0.38], [0.55, 0.78, 0.30], [0.55, -0.78, 0.30],
                     [0.90, 0.15, 0.45], [0.30, 0.60, 0.75], [0.30, -0.60, 0.75], [0.95, 0, 0.15]]
        .map(([a, b, c]) => toStar.clone().multiplyScalar(a).addScaledVector(side, b).addScaledVector(up, c).normalize());
      const blockers = systemPicks.filter(p => p.data.id !== selfId).map(p => ({ pos: p.pos, r: p.radius * 1.4 }));
      if (starR) blockers.push({ pos: new THREE.Vector3(0, 0, 0), r: starR * 1.6 });
      for (const dir of cands) {
        const cam = pos.clone().addScaledVector(dir, dist);
        let ok = true;
        for (const b of blockers) {
          if (cam.distanceTo(b.pos) < b.r || segPointDist(cam, pos, b.pos) < b.r) { ok = false; break; }
        }
        if (ok) return dir;
      }
      return cands[0];
    }

    function fly(toPos, toTgt, dur) {
      camAnim = { t: 0, dur, fromPos: camera.position.clone(), fromTgt: controls.target.clone(), toPos: toPos.clone(), toTgt: toTgt.clone() };
      controls.enabled = false;
    }
    controls.addEventListener('start', () => { camAnim = null; });

    // ---- 选中 / 悬停 ----
    /** 标签避让：按优先级（出生星 > 有建筑 > 戴森球 > 其他；行星名 > 规划 > 卫星名）依次放置，屏幕空间重叠的隐藏 */
    function declutterLabels(list, forceId) {
      const k = viewH / (2 * Math.tan(camera.fov * DEG / 2));     // sizeAttenuation=false 时 scale → 像素
      const placed = [];
      for (const L of list) {
        projV.copy(L.spr.position).project(camera);
        if (projV.z < -1 || projV.z > 1) { L.spr.visible = false; continue; }
        const sx = (projV.x * 0.5 + 0.5) * viewW, sy = (-projV.y * 0.5 + 0.5) * viewH;
        const h = L.H * k, w = h * L.aspect;
        const x0 = sx - w / 2 - 4, x1 = sx + w / 2 + 4, y0 = sy - h / 2 - 3, y1 = sy + h / 2 + 3;
        if (x1 < 0 || x0 > viewW || y1 < 0 || y0 > viewH) { L.spr.visible = false; continue; }
        let hit = false;
        if (L.starId !== forceId) {
          for (const p of placed) {
            if (x0 < p.x1 && x1 > p.x0 && y0 < p.y1 && y1 > p.y0) { hit = true; break; }
          }
        }
        L.spr.visible = !hit;
        if (!hit) placed.push({ x0, x1, y0, y1 });
      }
    }

    function applySelection() {
      // 选中圈已整体移除（用户定稿：3D 里的方括号选中框不好看）。
      // 选中态改由表格行高亮 + 顶部提示条体现，3D 画面不再叠任何选中标记。
      // 保留空实现：外部（app.js）在选中变化时会调它，删掉会变 undefined 调用。
    }

    function pickAt(clientX, clientY) {
      const rect = canvas.getBoundingClientRect();
      const mx = clientX - rect.left, my = clientY - rect.top;
      const pxPerUnit = rect.height * 0.5 / Math.tan(camera.fov * DEG / 2);
      let best = null, bestD = Infinity;
      const v = new THREE.Vector3();
      for (const p of pickList) {
        const world = p.mesh ? p.mesh.position : p.pos;
        v.copy(world).project(camera);
        if (v.z < -1 || v.z > 1) continue;
        const sx = (v.x * 0.5 + 0.5) * rect.width, sy = (-v.y * 0.5 + 0.5) * rect.height;
        const dist = camera.position.distanceTo(world);
        const rpx = Math.max(p.kind === 'star' ? 11 : 12, p.radius * pxPerUnit / Math.max(0.001, dist));
        const d = Math.hypot(sx - mx, sy - my);
        if (d <= rpx && d < bestD) { bestD = d; best = p; }
      }
      return best;
    }

    function tipText(p) {
      if (p.kind === 'star') {
        const st = p.data;
        const n = st.planets.length;
        const scanned = st.planets.filter(x => x.scanned).length;
        return `${st.name}　${starTypeText(st)}　${n} 行星（已探索 ${scanned}）` +
               (st.hiveCount ? `　巢穴 ${st.hiveCount}` : '') + (st.dyson ? `　戴森球 ${st.dyson.layers}层` : '');
      }
      const pl = p.data;
      const rr = getRows().find(x => x.pl.id === pl.id);
      return `${pl.name}　${pl.themeName}` + (rr ? `　开阔度 ${pl.spaceLevel ?? '—'}` : '') +
             (rr && rr.planText ? `　规划 ${rr.planText}` : '') + (pl.scanned ? '' : '　未探索');
    }

    canvas.addEventListener('pointermove', ev => {
      const p = pickAt(ev.clientX, ev.clientY);
      hover = p;
      hoverStarId = p && p.kind === 'star' ? p.data.id : null;
      if (!p) { tooltip.style.display = 'none'; hoverRing.visible = false; canvas.style.cursor = ''; return; }
      const rect = canvas.getBoundingClientRect();
      tooltip.textContent = tipText(p);
      tooltip.style.left = (ev.clientX - rect.left) + 'px';
      tooltip.style.top = (ev.clientY - rect.top) + 'px';
      tooltip.style.display = 'block';
      hoverRing.visible = true;
      hoverRing.position.copy(p.mesh ? p.mesh.position : p.pos);
      hoverRing.userData = { world: p.radius * (p.kind === 'star' ? 3.4 : 2.6), minFrac: p.kind === 'star' ? 0.04 : 0.035 };
      canvas.style.cursor = 'pointer';
    });
    canvas.addEventListener('pointerleave', () => {
      tooltip.style.display = 'none'; hoverRing.visible = false; hoverStarId = null;
    });

    canvas.addEventListener('click', ev => {
      const p = pickAt(ev.clientX, ev.clientY);
      if (!p) return;
      if (p.kind === 'planet') onPickPlanet(p.data.id);
    });
    canvas.addEventListener('dblclick', ev => {
      const p = pickAt(ev.clientX, ev.clientY);
      if (!p) return;
      if (p.kind === 'star') {
        if (view === 'galaxy') onEnterStar(p.data.id, null);
      } else if (view === 'galaxy') {
        onEnterStar(p.star.id, p.data.id);
      } else {
        // 恒星系内双击行星：镜头聚焦过去，并跟着它一起公转
        const dist = Math.max(11, p.radius * 11);
        const starR = groupSystem ? groupSystem.userData.starR : 0;
        const to = p.pos.clone().addScaledVector(focusDir(p.pos, p.data.id, dist, starR), dist);
        fly(to, p.pos.clone(), 650);
        followBody = bodyById[p.data.id] || null;
        if (followBody) followPrev.copy(followBody.pos);
      }
    });

    // ---- 尺寸 ----
    function resize() {
      const w = Math.max(1, host.clientWidth), h = Math.max(1, host.clientHeight);
      viewW = w; viewH = h;
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
      renderer.setSize(w, h);
      renderer.getDrawingBufferSize(tmpV2);
      composer.setSize(tmpV2.x, tmpV2.y);
      uPxScale.value = tmpV2.y * 0.5 / Math.tan(camera.fov * DEG / 2);
      const pr = tmpV2.y / h;   // 实际像素比
      [bgStars, ...(groupGalaxy ? groupGalaxy.children.filter(c => c.isPoints) : [])].forEach(pts => {
        pts.material.uniforms.uMinPx.value = pts.userData.minPx * pr;
        pts.material.uniforms.uMaxPx.value = pts.userData.maxPx * pr;
      });
    }

    // ---- 渲染循环 ----
    // active=false 时完全停掉（3D 面板被隐藏时仍然满帧渲染会和白屏竞争主线程，
    // 导致关闭 3D 后点表格有卡顿感 —— 见 app.js apply3DLayout）
    let active = true;
    let rafId = 0;
    let last = performance.now(), slowFrames = 0, frameCount = 0;
    function frame(now) {
      rafId = requestAnimationFrame(frame);
      const dt = Math.min(0.1, (now - last) / 1000);
      last = now;
      uTime.value += dt;

      if (camAnim) {
        camAnim.t += dt * 1000;
        const k = easeInOut(clamp(camAnim.t / camAnim.dur, 0, 1));
        camera.position.lerpVectors(camAnim.fromPos, camAnim.toPos, k);
        controls.target.lerpVectors(camAnim.fromTgt, camAnim.toTgt, k);
        if (k >= 1) { camAnim = null; controls.enabled = true; }
      }
      controls.update();

      for (const b of billboards) b.quaternion.copy(camera.quaternion);

      // 黑洞光子环：朝向相机（屏幕空间现象，需要始终正面朝向观察者）
      if (bhRings.length) {
        for (const r of bhRings) {
          if (!r.visible) continue;
          r.quaternion.copy(camera.quaternion);
        }
      }

      for (const s of spinners) s.obj.rotation.y += s.speed * dt;

      if (view === 'system' && bodies.length) {
        // 公转 / 自转：按游戏内时间推进（orbitalPeriod / rotationPeriod 单位是秒）
        simTime += dt * timeScale;
        for (const b of bodies) updateBody(b);
        // 聚焦某颗行星时，镜头跟着它走（否则行星会从画面里跑掉）
        if (followBody) {
          const d = _mv.copy(followBody.pos).sub(followPrev);
          if (d.lengthSq() > 0) {
            camera.position.add(d); controls.target.add(d);
            if (camAnim) { camAnim.fromPos.add(d); camAnim.toPos.add(d); camAnim.fromTgt.add(d); camAnim.toTgt.add(d); }
          }
          followPrev.copy(followBody.pos);
        }
        // 悬停环跟着天体（选中框已移除）
        if (hover && hover.kind === 'planet' && bodyById[hover.data.id]) hoverRing.position.copy(bodyById[hover.data.id].pos);
      }

      // 最小屏幕尺寸（悬停环不至于缩成看不见）
      const tanHalf = Math.tan(camera.fov * DEG / 2);
      const applyMin = (spr, world, minFrac) => {
        if (!minFrac) return;
        const d = camera.position.distanceTo(spr.position);
        const s = Math.max(world || 0, minFrac * d * tanHalf * 2);
        spr.scale.set(s, s, 1);
      };
      applyMin(hoverRing, hoverRing.userData.world, hoverRing.userData.minFrac);

      // 标签是固定屏幕尺寸，偏移要按距离换算成世界单位，才能始终贴在天体上/下方
      for (const a of labelAnchors) {
        const d = camera.position.distanceTo(a.base);
        const hWorld = a.spr.scale.y * tanHalf * 2 * d;
        const off = a.spr.center.y === 0 ? a.radius * 1.32 : a.radius * 1.08 + hWorld * 0.5;
        a.spr.position.copy(a.base);
        a.spr.position.y += a.dir * off;
      }

      if (view === 'galaxy') declutterLabels(galaxyLabels, hoverStarId);
      else declutterLabels(systemLabels, null);

      nebula.position.copy(camera.position);
      composer.render(scene, camera);

      // 性能兜底：持续掉帧时先关 MSAA，再降像素比
      frameCount++;
      if (dt > 0.034) slowFrames++;
      if (frameCount >= 90) {
        if (slowFrames > 60) {
          if (composer.dropMsaa()) resize();
          else if (pixelRatio > 1) { pixelRatio = Math.max(1, pixelRatio - 0.5); renderer.setPixelRatio(pixelRatio); resize(); }
        }
        frameCount = 0; slowFrames = 0;
      }
    }

    // ---- 启动 ----
    buildGalaxy();
    pickList = galaxyPicks;
    resize();
    window.addEventListener('resize', resize);

    // 吸积盘噪声贴图：异步加载。就绪后若正停在黑洞恒星系里，重建一次
    // （重建的目的是让盘层拿到真贴图，而不是当初的兜底灰纹）
    loadAcdiskTextures(() => {
      const st = currentStar;
      if (view === 'system' && st && st.type === 'BlackHole') {
        showSystem(st.id, focusPid, false);   // 用 focusPid，不能引 selectedPid 冲掉当前选中
      }
    });

    rafId = requestAnimationFrame(frame);

    /** 开/关渲染循环（3D 面板隐藏时必须关掉：否则每帧仍在跑 composer.render + 标签避让） */
    function setActive(on) {
      on = !!on;
      if (on === active) return;
      active = on;
      if (!on) {
        if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
        return;
      }
      // 恢复：重置计时基准，避免暂停期间累积出一个巨大的 dt
      last = performance.now();
      slowFrames = 0; frameCount = 0;
      // 面板刚从 display:none 变回可见时 clientWidth 可能还没结算，下一帧再量一次
      resize();
      requestAnimationFrame(resize);
      // 暂停期间 setSelected 只存了 selectedPid（没跑投影）→ 恢复时补一次，否则选中框丢失
      applySelection();
      rafId = requestAnimationFrame(frame);
    }

    return {
      resize,
      setActive,
      setCosmicMode,
      showGalaxy,
      showSystem,
      // 调试/回归：暴露场景与盘层信息（只读，不影响渲染）
      _debug: {
        scene,
        camera,
        controls,
        get acdiskTex() { return acdiskTextures; },
        get acdiskReady() { return acdiskReady; },
      },
      // 3D 关闭时表格选中不需要回传 3D（省掉 pickList.find + 投影 + 标签重算）
      setSelected(pid) { selectedPid = pid; if (active) applySelection(); },
      setTimeScale(k) { timeScale = Math.max(0, +k || 0); },
      get timeScale() { return timeScale; },
      get currentStar() { return currentStar; },
      get view() { return view; },
      info: { hdr: composer.hdr, msaa: composer.msaa, bloom: composer.bloom },
    };
  }

  window.StarView3D = { create };
})();
