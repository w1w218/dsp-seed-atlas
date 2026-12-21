# 星系浏览器实现方案（VIEWER-IMPL）

定位：`VIEWER-PLAN.md` 的 **S4b（字段扩展）+ S5（渲染）** 落地文档。方案已与用户逐条确认（2026-10-28）。
工程：`src\DspView`（net8 CLI，HTTP 服务 + 静态页面），数据源 `galaxy.json`。

## 0. 流程定位（用户定稿）

```
S2 初始生成（--seed --json）→ S3 规划（DspPlan，跑一次）→ 【锁定】
                                                          ↓
                        后续唯一动作：新存档 → DspSearcher --merge → 刷新网页
```

- 初始生成与规划**各只跑一次**，之后 `plan` 与手填规划文本作为基线长期保留
- 后续只做存档合并（名字/储量/黑雾/戴森球/采集器/开阔度/火种/已建状态）
- `meta.bestCost` 网页不使用、不校验、不清理（保留原值；手工改动后它不代表当前布局，属已知）

## 1. 列规范（27 列，按顺序）

> **27 列 = 视觉列数**（#1~#27）。DOM 侧 #1~#3 合并成 **1 个 `td[data-k="star"]`**（带 `rowspan`，内部用 `<br>`
> 分三行），所以 `app.js` 的 `COLS` 数组实际是 **25 项**（11 顶层 + `VEINS.map` 展开的 14 矿）。
> 改列时两处都要对得上，别只数 `COLS.length`。

| # | 列 | 内容 | 空值规则 |
|---|---|---|---|
| 1 | 恒星 | 存档中文恒星名 | — |
| 2 | 恒星类型 | 主序星按光谱（`G型恒星`/`O型星`…）；`黑洞`/`中子星`/`白矮星`/`巨星` 直接显示 | — |
| 3 | 恒星光度 | `luminosity` 3 位小数 | 0 空白 |
| 4 | 行星名 | 存档中文行星名 | — |
| 5 | 主题 | `themeName` | — |
| 6 | 开阔度 | 空间档 1~10（10 最空旷） | 未探索 `—` |
| 7 | 规划 | **可编辑自由文本**；初始值 = 该行星 `plan.slots` 槽名拼接（如 `铁块-0`）；无槽为空 | 空 |
| 8 | 距离 | `distanceFromBirth` 光年，2 位 | 0 显示 `0` |
| 9 | 备注 | 拼接：`硫酸`（waterItemId=1116）/ `采集站 6/40`（气巨冰巨）/ `戴森球 5层·在建2`（所属恒星系） | 无内容空白 |
| 10 | 黑雾 | 文本 = 该行星黑雾基地数（`max(blackHoleBases 本地, blackHoleBasesRelay 全局)`）；背景色按所属恒星系**太空巢穴数 1~6** 浅红→深红 | 0 空白、无色 |
| 11–24 | 铁 铜 硅 钛 石 煤 油 可燃冰 金伯利 分形硅 有机晶体 光栅石 刺笋 单极磁 | `已规划/未规划`（工厂 veinPool：`minerCount>0` 蓝 / `==0` 绿）；0 的一边不显示；`已规划+未规划 < 初始储量×10%` 时已规划标红；油按 amount/25000 显示 /s；**模型推算（未探索行星，`amountSource="model"`）= 白色** | 全 0 空白 |
| 25–27 | 氢/min 重氢/min 可燃冰气/min | 气巨/冰巨气体：每采集站速率 × **40 站** × 60s（`planet.gas.speeds`，已含恒星系数^0.3） | 无气体空白 |

**颜色语义**

- 规划列文本色：已建（`hasFactory`）= **绿**；未建 = **蓝**；未探索 = 灰
- 黑雾列背景：巢穴数 / 6 映射 6 级色阶（普通星 ≤3 → 浅~中红；黑洞 ≤6 → 最深）
- 未探索行：整行 55% 不透明度

**交互**

- 表头 sticky（分组色条 + 列名）；点击排序（按原始数值）
- 筛选：恒星 / 主题 / 已探索 / 有黑雾 / 有规划 / 有戴森球；搜索框匹配行星名/恒星名/id
- 规划单元格：双击进入编辑 → 回车/失焦保存（走 `POST /api/notes`）→ 成功按已建/未建上色，失败标红回滚
- 行双击 → 3D 进入该行星所在恒星系并高亮

## 2. 3D 规范

> 2026-12-04 起 3D 渲染实现已从 `app.js` 抽到独立模块 **`Templates/star3d.js`**（`window.StarView3D.create({host,getGalaxy,getRows,onPickPlanet,onEnterStar})`），
> `app.js` 只保留桥接（`init3D` / `apply3DLayout` / `showGalaxyView` / `enterStarSystem` / `selectStar` / `sync3DSelection`）。
> 尺寸/配色/着色器的权威数值见 **§10**；本节只描述结构与交互。

### 星系视图（默认）

- 恒星按 `stars[].position`（光年）布置，最大星距归一化到 90 世界单位；点精灵（锐核 + 光晕），颜色按光谱/类型
- 恒星名标签全部创建，**每帧做屏幕空间 AABB 避让**（优先级：出生星 > 有已建行星 > 其他；悬停的恒星强制显示）
- **不画任何状态环**：已建/有规划的蓝绿圈、戴森球的青双环、巢穴标记都按用户要求移除；
  「已建」只由恒星名标签颜色体现（绿 `#9fe3b8`），巢穴只在进入恒星系后显示，戴森球在恒星系里以壳层示意
- 悬停 tooltip：星名/类型/行星数/已探索数/巢穴数/戴森球层数
- **双击恒星 → 恒星系视图**（黑场淡入淡出 + 镜头 tween）

### 恒星系视图

- 中心恒星：程序化着色（米粒组织双频 fbm + 临边昏暗 + 色球边缘）+ 始终朝向相机的日冕面片；巨星更大更斑驳
- 轨道：细线 `LineLoop`（顶点色，行星处最亮）+ 极淡的渐隐环带（逐像素 `atan`，避免 ±π 接缝）+ 行星身后短亮弧
- 行星：程序化着色（22 个主题参数表 + 3D value noise fbm，无外部贴图）；中心恒星方向漫反射 + 观察方向补光
  + 高光 + 菲涅尔大气边缘光 + 背面球壳大气外晕；熔岩裂纹用 fbm=0.5 等值线，冰盖带噪声纹理，气巨纬向条带 + 风暴斑
- 卫星：**每颗独立轨道**（母体 = `orbitAround` 匹配的行星 `number`，语义见 §10），同一母体的卫星按 `orbit.radius`
  升序依次外排，轨道面用卫星自己的 `inclination/longitude`；显示半径固定 0.38
- **运动（2026-12-05）**：行星/卫星按 `orbitalPeriod` 公转、按 `rotationPeriod` 自转（负 = 反向）、自转轴按 `obliquity`
  倾斜（潮汐锁定不自转）；轨道线顶点色、渐隐环带相位、身后亮弧都跟着相位走；聚焦某颗天体时镜头跟随。
  工具栏「时间流速」可选 静止 / ×1 / ×20（默认）/ ×100 / ×500（1 现实秒 = N 游戏秒）
- 标签：无底框描边字，屏幕空间避让；偏移按屏幕尺寸换算成世界单位，始终贴在天体上/下方
- 聚焦行星：镜头方向在 8 个候选里选第一个不被其它天体遮挡的向阳侧（`focusDir`）
- 戴森球：无几何数据 → 画经纬线壳层，点亮比例 = `built/(built+empty)`（仅进度示意）
- 巢穴：恒星名标签第二行红字 `◆ 巢穴 n`（`anchorBottom`）
- 点击行星 → 详情卡 + 表格滚动高亮；**ESC → 返回星系视图**；滚轮缩放、拖拽旋转
- 后处理：自写全屏 Bloom（不引入 EffectComposer），见 §10

### 联动

| 动作 | 效果 |
|---|---|
| 表格双击行（非「恒星」列） | 切恒星系 + 选中并聚焦该行星 |
| 表格双击「恒星」列 | 切恒星系 + **选中恒星本身**（不选行星） |
| 3D 单击行星 | 表格滚动高亮 |
| ESC | 恒星系 → 星系视图 |
| 深链 | `#star=<恒星id>[&planet=<行星id>]` 直接进入恒星系（可带聚焦行星） |

## 3. 数据模型增量（S4b）

`galaxy.json` 新增字段（其余不变；`plan` / `planNote` 不被 merge 改写）：

```jsonc
"planets": [{
  "radius": 200.0,              // PlanetData.radius（3D 大小；气巨渲染时再 ×10）
  "waterItemId": 0,             // 0 无水 / 1000 水 / 1116 硫酸
  "spaceLevel": 6,              // 开阔度（空间档 1~10）；未扫描 null
  "collectors": 6,              // 气巨/冰巨采集站数（仅存档有；否则 null）
  "hasFactory": true,           // 存档实体数 > 0
  "blackHoleBases": 2,          // 地面黑雾基地数（本地 factory bases 口径）
  "blackHoleBasesRelay": 0,     // 黑雾基地 relay 口径（全局，含未登陆行星）
  "gas": { "items": [1120, 1121], "speeds": [0.7456, 0.0270] },   // 气巨/冰巨气体：每秒每站，已含恒星系数^0.3
  "planNote": "铁块-0",         // 手填/派生规划文本；merge 不改
  "orbitalPeriod": 5347.2,      // 公转周期（秒）；3D 动画用
  "rotationPeriod": 174.3,      // 自转周期（秒）；负 = 反向自转
  "obliquity": 3.2              // 自转轴倾角（度）
}],
"veins": [{
  "type": 7, "groups": 18, "initialAmount": 1320000,
  "currentAmount": 1110543,     // 运行时当前值（工厂 veinPool 优先，否则扫描段/模型）
  "plannedAmount": 800000,      // minerCount>0 的 amount 之和（已规划采集）
  "unplannedAmount": 310543,    // minerCount==0 的 amount 之和（未规划采集 = 开采潜力）
  "amountSource": "factory"     // model | save | factory
}],
"stars": [{
  "hiveCount": 2,               // 太空巢穴数（1~6，已按 isAlive 判活）
  "dyson": { "layers": 5, "empty": 3, "built": 2, "rocketsInFlight": 120 }   // 只区分空层/有建造层
}],
"meta": { "save": { "tinders": [ { "targetPlanetId": 103, "stage": 2,
            "speed": 0.45, "etaMinutes": 3.2 } ] } }
```

生成/更新来源：

- `orbitalPeriod`/`rotationPeriod`/`obliquity`（2026-12-05 新增，3D 动画用）：
  `GalaxyJson.cs` 初始生成即写入；`Merge.cs` 每次 merge 都按引擎值写回（保证 merge 之后一定有）；
  旧 galaxy.json 可用 `DspSearcher --enrich <galaxy.json>` 一次性补齐（只加这三个字段，不动 plan/planNote/save/veins，
  写前备份 `.bak-enrich`，幂等）
- `radius`/`waterItemId`：`GalaxyJson.cs` 从 `PlanetData` 写入（**需改代码并重新生成一次**）
- `spaceLevel`：`SpaceAnalyzer.Analyze(veinDirs, radius)`（merge 内调用；未扫描无矿组 → null）
- `collectors`/`hasFactory`/`blackHoleBases`：`FactoryExtractor.Extract`
- `blackHoleBasesRelay`：`HiveExtractor` relay 活跃投放数（未登陆行星也有值）
- `gas`：`Merge.cs` 由 `pdata.gasItems / gasSpeeds × coef` 写入（`coef` 含恒星资源系数^0.3）
- `veins[].amountSource`：初始生成 = `model`；merge 时工厂段有 `veinPool` → `factory`（同时写
  `currentAmount`/`plannedAmount`/`unplannedAmount`），否则回退扫描段 `save`（只写 `currentAmount`）
- `hiveCount`：`HiveExtractor.Extract` 按恒星聚合
- `dyson`：`DysonExtractor.Extract`（按恒星 index 映射）
- `tinders`（含 ETA）：`HiveSummary.Tinders` + `SpaceSectorExtractor.Astros`；
  `ETA(min) = dist(m) / speed(m/s) / 60`，`1 ly = 2,400,000 m`

## 4. 服务模式（C# / HttpListener）

```
DspView --galaxy <galaxy.json> [--serve] [--port 8765]     # 无 --serve 只生成 web\
```

- `GET /`、`/app.js`、`/style.css`、`/lib/*` → 静态文件（白名单路径，防目录穿越）
- `GET /api/galaxy` → galaxy.json 原文（前端优先用它；`file://` 回退 `galaxy-data.js`）
- `POST /api/notes` → `{ "notes": { "103": "磁线圈组-0", "2101": "晶格硅 120/min" } }`
  - 校验：行星 id 存在、文本长度 ≤ 200、非探索行星允许填写
  - 写回 `planets[].planNote`；写前备份 `galaxy.json.bak-note`；返回 `{ok, errors}`
- 保存后前端即时更新颜色（不再整页刷新）
- 单用户本地使用，无并发控制（单进程写）

**为什么不用 Python**：零新依赖（HttpListener 属 BCL）、校验逻辑与 C# 侧共用、Newtonsoft 保字段顺序/数字格式避免无意义 diff。

## 5. 工程结构

```
src\
├── DspView\
│   ├── Program.cs          CLI 解析 + 服务启动 + 打开浏览器
│   ├── Renderer.cs         galaxy.json → galaxy-data.js；复制模板与 lib
│   ├── Api.cs              静态文件 + /api/galaxy + /api/notes（HttpListener）
│   ├── Templates\          index.html / app.js / star3d.js / style.css
│   └── lib\                three.min.js（r128 UMD）/ OrbitControls.js
└── DspCore48\…             Merge.cs 扩字段（S4b）
```

产物：`<galaxy 同目录>\web\`（index.html / app.js / style.css / galaxy-data.js / lib\）

技术：three@0.128.0 UMD（`file://` 与 http 均可用）、原生 JS、无构建步骤。

## 6. 实施顺序与验收

**S4b 字段扩展**
1. `GalaxyJson.cs` 加 `radius`/`waterItemId`
2. 重新生成（`--seed 84272982 --resource-multiplier 0.1 --json`）→ `DspPlan apply`（恢复 plan）→ `DspSearcher --merge`（扩展版）
3. 验收：新字段齐全；plan 40 槽不变；merge 后 84/85 储量一致

**S5-V1 表格 + 服务**
4. DspView + 模板 + 27 列渲染 + 颜色/空白规则 + 火种预警条 + `/api/notes` 保存
5. 验收：`--serve` 打开 243 行；规划编辑保存后 galaxy.json 的 `planNote` 更新且页面颜色刷新；`file://` 只读可看

**S5-V2 星系 3D**
6. 恒星按 position/光谱/光度；6ly 球壳；规划环/巢穴环；悬停；双击进入
7. 验收：64 星位置/颜色正确；双击进入对应恒星系

**S5-V3 恒星系 3D + 联动**
8. 轨道/相位/行星半径/卫星；规划标签；详情卡；表格双向联动；ESC 回退
9. 验收：母星系（内阶一）4 行星轨道方向与游戏一致；联动生效

**S5-V4 打磨**
10. 列宽/冻结、预设筛选、图例、移动端基本可用、性能抽查

## 7. 风险与已定决策

- 轨道旋转顺序：先按原版合成实现，用 seed 84272982 母星系肉眼校准
- 未探索行星：开阔度 `—`、采集站/黑雾/戴森球/已建均空
- 恒星标签：常驻仅出生星 + 有已建行星（`hasFactory`）的恒星，其余悬停显示（避免糊屏）
- 黑雾色阶按 6 级映射（普通星 ≤3、黑洞 ≤6）
- `bestCost` 不显示不校验（用户定）
- 规划是自由文本，不做槽位互斥校验（用户定）

## 8. 已实现状态（2026-10-28）

- **S4b 字段扩展** ✅：`GalaxyJson.cs` 加 `radius`/`waterItemId`；`Merge.cs` 扩展写入
  `spaceLevel`/`collectors`/`hasFactory`/`blackHoleBases`/`blackHoleBasesRelay`/`hiveCount`/`dyson`/`meta.save.tinders`
- **S5-V1 表格 + 服务** ✅：`DspView --galaxy <json> [--serve] [--port 8765]`；27 列（含氢/重氢/可燃冰气）、颜色语义、空白规则、
  火种预警条、规划单元格编辑（`POST /api/notes` 写回 `planNote`）
- **S5-V2 星系 3D** ✅：恒星位置/光谱色/光度大小、6ly 球壳、规划黄环、巢穴红环、双击进入恒星系
  （注：6ly 球壳/规划黄环/巢穴红环已在 10-31 重做中移除，见 §9）
- **S5-V3 恒星系 3D** ✅：轨道（lon→inc 旋转）/相位/行星半径/卫星绕行/规划标签/详情卡/ESC 回退/表格双击联动
- **深链**：`index.html#star=<恒星id>` 直接进入恒星系（分享/截图用）

**已验证**：`--serve` 下 `GET /` 200、`GET /api/galaxy` 200、`POST /api/notes` 写入 `planNote`
并生成 `.bak-note`；Edge headless 截图确认表格 243 行、颜色语义、备注/黑雾色阶、两套 3D 视图渲染正常。
修复过程：卫星曾被错画在恒星旁（`orbitAround` 是序号不是 planetId）、相机裁掉内圈轨道。

**2026-10-29 UI 调整**

- 3D 显隐开关（工具栏「3D 开/关」）：关闭时表格占满全宽，状态存 `localStorage`，3D 懒初始化（关闭时不建渲染器）；
  **关闭时同时停渲染循环**（2026-12-05 修，见 §11）
- 恒星 3 列（恒星/类型/光度）合并为 rowspan 单元格：1 个行星只显名；≥2 个行星显 名/类型/光度 三行
- 黑雾列改 6 级实色（`#3a1f1c → #c03a24`，6 级内描边），巢穴数 1~6 层次明显
- 恒星列 + 行星名列横向滚动冻结（用 `td.star-frozen`/`td.name-frozen` 类名而非 `nth-child`，避免 rowspan 后续行错位；表格 `width: max-content` 保证冻结偏移准确）

**2026-10-29 修复（重要）**

- 根因：`init3D` 被调用两次（`init3DToggle` 内一次 + 启动流程一次）→ 两个 canvas 叠加：
  上层 canvas 吞掉鼠标事件（旋转/缩放/悬停/双击全失效），且两个 canvas 撑高 `#three` 把详情/图例/提示挤出可视区
- 修复：`init3D` 幂等守卫（`if (renderer) return`）+ 清残留 canvas + canvas 绝对定位（不参与 flex 高度）+ 单次初始化
  （`apply3DLayout` 统一入口）；双击表格时若 3D 关闭则自动打开
- 验证：dump DOM 确认 canvas=1、`#detail`/`#legend`/`#hint` 可见；截图确认详情面板与图例恢复（用户实测交互正常）

**2026-12-04 / 12-05 3D 表现重写**（详见 §10）

- 3D 渲染抽成 `Templates/star3d.js`（约 1300 行），`app.js` 943 → 498 行，只留桥接
- 行星/恒星/背景全部**程序化着色**（无外部贴图），自写 HDR + Bloom 后处理（无新依赖、离线可用）
- 卫星改为**每颗独立轨道**；修正 `orbitAround` 语义（母行星的 `number`，不是 planetId），不再有"卫星的卫星"
- 总视图去掉全部状态环；巢穴标记只在恒星系里显示
- 黑洞/中子星外观重做；表格双击「恒星」列改为选中恒星

**待人工核对**（视觉细节，不影响功能）：1 号星（熔岩）标识是否易认、恒星系内标签重叠、
轨道倾角/经度方向是否与游戏一致。

## 8b. 已知问题 / 待办

- **工厂段解析（2026-10-29 已修复）**：原症状 —— my-save定位到工厂但 `enemySystem` 池序列错位
  （`[groundPool:replicators] cap=3 cur=1000001`）→ `hasFactory`/`collectors`/`blackHoleBases` 为空。
  四个根因（全部对照 `ref\decomp-full` 修正）：
  1. **bases 池漏读 ObjectPool 槽位标记**：`bases` 是 `ObjectPool<DFGBaseComponent>`（class 元素），
     每槽前多一个 int32（有元素=槽位号，空=0）；其余 6 池是 `DataPool<T>` 没有。
  2. **`SkipGDBuilder` 结构整体错误**：真结构 = `U8 版占位 + I16 protoId + FlexibleInt instId +
     [instId>0: I16 instBuilderId] + pos(3F32) + rot(4F32) + [protoId==8127: F32 length] +
     I32 matterNeeded + I16 matterSpeed + I16 connections.Length + I16×N + U8 rank`。
  3. **`SkipPrebuild` 漏跳「非空元素后的 16 个连接标志」**：`PlanetFactory.Export` 在
     `prebuildPool[m].Export(w)` 之后、且仅 `id != 0` 时写 `prebuildConnPool[m*16..+16]`
     （0→1 字节；非 0→1 字节+int32）。漏跳会让后续元素错位（6002 现场差 24 字节）。
  4. **`TryHashProbe` 的 hashPool 上限 10 万太严**：巨型基地 hashPool 可达 18.5 万条（6001），
     旧上限直接判失败后回退到错误 bucketCount（140）→ 三 cursor 读成垃圾（cur=18）。放宽到 500 万。
  - 结果（my-save）：**100 个工厂**，含之前漏掉的母星 103（42,822 实体）与 Pishpai I 号星 6001
    （73,425 实体 / 2104 星际物流站 7 个，与游戏内一致）；回归 982 / my-save / 057 均不变
  - 黑雾基地仍双口径：本地（工厂段残留）+ relay（全局，含未登陆行星）
- 未扫描行星：开阔度/采集站/黑雾/戴森球/已建均空（数据源不存在，非 bug）
- **「已探索」判定（2026-10-30 修）**：`scanned` 来自存档已扫描段，只记录**玩家登陆过**的行星；
  气巨/冰巨不能登陆（采集站在轨道上）→ 恒为 false，会出现「建了 40 个采集站却显示未探索」。
  前端加载数据后归一化：`scanned || hasFactory || collectors>0` 即视为已探索
  （当前档 4 颗气巨命中：102/403/701/1502）；无采集站的气巨仍显示未探索（合理）
- 大档（900MB+）存档解析/融合必须走 **`DspSave`（net8 x64）**；x86 的 DspSearcher 会 OOM
  （精算仍必须 x86，存档解析不需要）

## 9. 2026-10-31 3D 尺寸/颜色重做（对照游戏星图截图）

> ⚠️ **本节大部分结论已被 §10（2026-12-04/05 重写）覆盖**：行星不再是"按主题平涂纯色"而是程序化着色；
> 黑洞不再是"紫红光球"而是黑视界 + 吸积盘；卫星轨道不再取母行星轨道平面、也没有"卫星 0.45"这一档；
> 总视图的状态环全部移除。保留本节只为追溯当时的决策，**实现口径以 §10 为准**。

**尺寸体系**（`app.js` 顶部常量）

- 行星按游戏 `realRadius = radius × scale` 取数：普通行星 200×1=200，气巨 80×10=**800**（气巨大是常态，不是 bug）
- 视觉半径用 **sqrt 压缩**：`planetRadius = sqrt(realRadius/200)` → 普通 1.0、气巨 2.0、卫星 0.45
- 恒星 `starRadius = 3.2 + log10(max(0.005,lum)+1)×1.2`（G≈3.56 / O≈4.7 / 黑洞 2.4 / 中子星 2.6）
- 比例：恒星 : 气巨 : 行星 : 卫星 ≈ 7 : 4 : 2 : 1 —— 行星不再大于恒星
- 卫星轨道 `max(母星半径×2.4, 1.6)`，气巨不再吞卫星

**轨道**

- 距离改 **sqrt 压缩**（`sqrt(orbR/maxOrbR)×46`），外圈更密，内圈行星不再挤成一团
- 下限 `max(R, starR×1.5 + planetR)` 防穿模
- 轨道平面：外缘落在轨迹线上（`RingGeometry` 外径 = R），向内侧 `0.12R+0.4` 范围用 `ShaderMaterial` 做径向 alpha（`pow(t,1.6)`，外亮内透→融入背景）；不是以轨道线为中心的对称环带；中心留 1px 细线
- 卫星轨道同款：中心在母行星、平面取母行星轨道平面（`planetQ`），alpha 固定 0.20
- 轨迹线：行星身后 110° 弧，`AdditiveBlending + vertexColors` 从行星色渐变到黑 → 一头浓一头淡

**颜色**

- 行星：Gas 青绿 `#7fe0b0`、Vocano 橙红 `#e0663f`、Ocean 青蓝 `#35b8c8`、Desert 土黄 `#d8a878`、Ice 白蓝 `#cfe8f5`
  - 修 bug：原 `PLANET_COLOR` 键写的是 `Lava`，数据里是 `Vocano` → 火山行星全落默认灰
- 恒星：光谱饱和色（O/B 蓝白、F 白、G 金黄、K 橙、M 橙红）
- 星系视图：`gs = 1.2 + pow(lum,0.3)×2.6` + 纹理收敛（颜色 4%~45% 淡出）+ 亮星叠一枚 `0.30gs` 白核 → 从"白雾团"变"彩色亮点"
- 背景星点调暗（size 1.2 / opacity 0.5）

**恒星外观（2026-10-31 下午，对照游戏星图）**

- 恒星本体从平涂球改为 **ShaderMaterial**（`41c37bc`）：白热核心 `#fffdf2` + 菲涅尔边缘发光 `pow(1-dot,2.2)`
  + 两阶 value noise 表面滴流；`makeStarMaterial(color, uNoise, uCoreEdge)` 参数控制
  （巨星 `noise=0.75 / coreEdge=0.45` 呈斑驳，其余 `0.15 / 0.80`）
- 恒星系视图额外叠 **Canvas 径向渐变日冕 sprite**（`makeSunGlow`）：0% 纯白 → 5% 象牙白 → 12% 纯色 →
  26% 70% → 50% 22% → 78% 8% → 透明，AdditiveBlending
- 特殊恒星配色（`bbdac23`）：**黑洞 `0xd94bff` 紫红光球（不再黑球+描边）**、中子星 `0x9a86ff` 紫蓝、
  白矮 `0xeaf2ff`、巨星大球（`starRadius ×2.4`，M/K 橙红 `0xff6a20` / B/A/O 用光谱色）、O 星青蓝 `0x66c8ff`
- 星系视图：sprite 色晕 `gs = 1.2 + pow(lum,0.3)×2.6` + 亮星（`lum > 0.25`）叠 `0.30×gs` 白核
- 恒星名标签：出生星（白）+ 所有有已建行星（`hasFactory`）的恒星（绿 `#9fe3b8`），其余悬停显示
- **同步移除**（旧文档残留，勿再参考）：`6ly` 线框球壳、规划黄环、巢穴红环、出生星光环

**注意**：`Renderer` 从 `bin\...\Templates` 复制模板，改 `DspView\Templates` 后必须 **重新 build** 再跑 `DspView --galaxy`，否则 web 目录仍是旧版。

## 10. 2026-12-04 / 12-05 3D 表现重写（对照《戴森球计划》星图）

> 权威数值都在 `Templates/star3d.js` 顶部常量与各 shader 里，本节记录口径与结论，避免以后再踩同样的坑。

**模块划分**

- `star3d.js` 暴露 `window.StarView3D = { create }`；`create({host,getGalaxy,getRows,onPickPlanet,onEnterStar})`
  返回 `{ resize, showGalaxy, showSystem, setSelected, currentStar, view, info:{hdr,msaa,bloom} }`
- 三个文件都是普通 `<script>`（无 ES module、无 CDN），`file://` 直接可跑；three.js 仍是 r128 UMD

**尺寸体系**

- 行星：`planetRadius = sqrt(realRadius/200)`（普通 1.0、气巨 2.0）× `PLANET_SCALE = 1.5`
- 卫星：固定 `MOON_RADIUS = 0.38`（数据里卫星 `radius` 也是 200，照搬会和行星一样大）
- 恒星：`3.2 + log10(max(0.005,lum)+1)×1.2`；巨星 ×2.4；黑洞 3.0 / 中子星 2.2 / 白矮 2.6
- 轨道：`sqrt(orbR/maxOrbR) × 46`，下限 `max(R, starR×1.5 + planetR)`
- 卫星轨道：`r2 = max(parentR×1.75, 2.0) + slot × max(parentR×1.1, 1.25)`

**`orbitAround` 语义（重要）**

- 依据 `DspCore48\PlanetGen.cs`：`if (orbitAround == planets[i].number && planets[i].orbitAround == 0) orbitAroundPlanet = planets[i]`
- 即 `orbitAround` 匹配的是**母行星的 `number` 字段**，不是 planetId 尾号（行星 id = `starId×100 + index + 1`，名字里的"X号星"来自 `index+1`，与 `number` 无关）
- 母行星必须自己绕恒星 → **不存在"卫星的卫星"**；卫星的 `number` 与行星的 `number` 会重号，查找母体时必须先排除卫星
- 全存档 31 颗卫星的母体全部是气态巨行星。例：蛇夫座36 的 3号星绕 2号星（冰巨星）、5号星绕 4号星（气态巨星）

**着色**

- 行星：22 个 `themeName` 主题参数表 + 3D value noise（5 octave fbm）；`probit` 查表把 `landPercent` 换算成海平面阈值；
  受光 `lit = col × (0.05 + day × uLightColor + fill) + uLightColor × sp2 × day`，`fill = 0.16 × max(dot(N,V),0)`
  （否则聚焦时看到的是背光面一片黑）
- 恒星：米粒组织（双频 fbm 随时间翻腾）+ 临边昏暗 + 色球边缘 + 朝向相机的日冕面片
- **黑洞**：视界球纯黑（1.25R）+ 屏幕空间光子环（1.25R→1.80R）+ 两层真 3D 吸积盘
  （内缘 1.80R/1.76R，外缘 3.8R/7.2R）。盘倾角固定，相机绕行时自然出现
  「斜看椭圆、侧看线」；内圈白热 → 淡蓝 → 外圈深蓝，多普勒不对称增亮。
  黑洞本体半径 3.0。详见 §13
- **中子星**：本体 sr = 0.75（比普通行星还小）+ 青白喷流（绝对长度 90，`0x8ceaff`）
  + 16 条随机错开的紫色偶极磁力线。详见 §13
  - 坑：CylinderGeometry 的 `uv.y = 0` 在**远端**（粗的那头），旧 shader `pow(1-uv.y,2.2)`
    让最粗的一端最亮，于是两头各糊出一个亮团；进动到轴正对相机时屏幕上只剩一团。
    现在靠 `smoothstep(0,0.10,along) × exp(-along*1.1)` 的沿轴剖面压住喷口
  - 十字星芒试过，**用户不要，已删除**

**后处理（自写，不引入 EffectComposer）**

- HDR 半浮点场景 RT + MSAA 4x → 阈值预滤波（threshold 0.95 / knee 0.20）→ 5 级 down/up 模糊
  → 合成（高光软肩 0.62、暗角、抖动）
- 性能兜底：持续掉帧先关 MSAA，再降 pixelRatio

**标签 / 拾取 / 镜头**

- 标签每帧屏幕空间避让；恒星系标签用 `labelAnchors` 按距离换算世界偏移贴靠
- 屏幕空间拾取 `pickAt`；镜头 `fly` tween + 黑场淡入淡出 `fadeThrough`；`focusDir` + `segPointDist` 避遮挡

**总视图标记（现状）**

- 一个状态环都不画（用户要求，蓝绿圈和戴森球青双环都删了）；`screenMin` / `addRing` 相关死代码已清理
- 图例只剩「恒星 / 巢穴（进入恒星系后显示）」

**运动（公转 / 自转，2026-12-05）**

- 数据：`galaxy.json` 原先**没有**周期字段；`DspCore48\PlanetGen.cs` 里有 `orbitalPeriod`（秒）、
  `rotationPeriod`（秒，负 = 反向）、`obliquity`（度）。三处写入：初始生成 `GalaxyJson.cs`、
  `Merge.cs`（每次 merge 都写回）、`DspSearcher --enrich <galaxy.json>`（给旧 json 一次性补齐，只加字段 + 备份）
- 实现：`bodies[]` 每个天体一条 `{pl,pos,mesh,shell,q,R,ang,phase0,period,rotPeriod,locked,parent,orbit,trail}`；
  每帧 `updateBody()` 推进相位 → 更新 mesh 位置、自转角、轨道线顶点色、环带 `uPhase`、身后亮弧顶点；
  卫星的轨道组 `orbit.g.position` 每帧摆到母行星位置；`pos` 与 `systemPicks` / `labelAnchors` **共享同一个
  Vector3**，所以拾取、标签、选中框、悬停环自动跟随
- 镜头：聚焦行星时 `followBody` 每帧把天体位移叠加到 `camera.position` / `controls.target`（含 tween 端点）
- 尺度：全存档公转周期 15.6 分钟 ~ 22.8 小时、自转 99~704 秒（游戏内秒）。1:1 几乎看不出，所以默认 ×20
- 兜底：`orbitalPeriod` 缺失时行星按开普勒第三定律估算（`sqrt(4π²a³/(G·M))`，G=1.35385519905204E-06）；
  卫星缺母行星质量无法估算 → 静止
- 注意：`DspSearcher`（net48 x86）构建需要 `DSP_GAME_DIR` 指向游戏安装目录，且 LDB 从相对路径 `Prototypes/` 读，
  **必须在 `bin\Debug\net48` 目录下运行** `--enrich`

**验证方式**

- `_scratch/view3d/`：`galaxy.json` + `puppeteer-core` + `shot2.js`（headless Chrome + swiftshader），
  参数 `out/star/planet/dsf/clip/wheel/wait/eval`；`#star=<id>&planet=<pid>` 深链截图，控制台无报错
- `dotnet build -c Debug` → `DspView.exe --galaxy <json>` 端到端生成 `web/` 后再截图
- 教训：改模板文件不要用 `io.open(p,'w',newline='utf-8')`——`newline` 非法时 `open()` 会**先截断再抛错**，
  曾把 `star3d.js` 清成 0 字节；用 Edit/Write 工具或 `newline='\n'`
- 注意：`Renderer` 从 `bin\...\Templates` 复制模板，改 `DspView\Templates` 后必须重新 build 再跑 `DspView --galaxy`

## 11. 2026-12-05 修复：3D 关闭后点表格卡顿

**症状**（用户报告）：3D 开时一切正常；关掉 3D 后点表格行有明细的卡顿感。

**根因**：`main.no3d #side { display: none }` 只是隐藏了面板，**`star3d.js` 的 `requestAnimationFrame(frame)` 循环没有停**。
关闭后 `#three` 尺寸变 0，但每帧仍在跑：

- `composer.render()` —— 场景渲染 + 5 级降采样/Bloom 合成
- `declutterLabels()` —— 每帧把所有标签投影到屏幕并做 O(n²) 矩形重叠检测
- 243 个 `labelAnchors` 的位置重算

这些持续占用主线程，点击事件要排队，于是“点一下卡一下”。
实测（headless + swiftshader，hook WebGL `drawElements/drawArrays`）：

| 状态 | 每秒绘制调用 | 点击→布局 |
|---|---|---|
| 3D 开（旧） | 440 | 1.93ms |
| **3D 关（旧）** | **7462**（canvas 0×0 空转，反而更费） | 0.77ms |
| 3D 关（新） | **0** | 0.55ms |

注意“点击→布局”本身一直很快 —— 卡顿来自**持续的后台渲染抢占调度**，不是单次点击的计算量。

**修复**（两处，改动很小）：

- `star3d.js`：新增 `setActive(on)` 接口。`frame()` 里把 rAF 句柄存进 `rafId`；
  `setActive(false)` 时 `cancelAnimationFrame`；`setActive(true)` 时重置 `last/slowFrames/frameCount`、
  `resize()`（下一帧再量一次，因为面板刚从 `display:none` 变可见时 `clientWidth` 还没结算）、
  **补一次 `applySelection()`**（暂停期间 `setSelected` 只存了 `selectedPid`，不补会丢选中框）
- `app.js`：`apply3DLayout()` 在 `off` 分支调 `V3D.setActive(false)`，打开分支调 `setActive(true)`；
  `init3D()` 末尾按当前布局同步一次；删掉已无用的 `resize3D()`

**验证**（`_scratch/view3d/perf3d.js` + `check_switch.js`）：

- 3D 关 → 绘制调用 **7462 → 0**；重开 → 恢复（~500 次/秒，canvas 706×737）
- 以「3D 关」启动：不建 canvas（懒初始化）；关→点表格→重开：选中态保持
- 3D 关时双击表格行：自动打开 3D 并进入恒星系（原有行为不变）
- 表格点击的选中/详情在三种状态下全部正确，无页面错误；星系/恒星系截图正常

**教训**：`display: none` 不等于“停止工作”。任何常驻的 rAF 循环都必须有显式的启停开关，
否则隐藏的 canvas 会以极小尺寸高频空转，既费电又抢主线程。



## 12. 2026-12-09 新增：宇宙讯息页签 + 星图三态标记

**需求**（用户定稿）：3D 部分改成 Tab 页 —— 一个 Tab 显示现有 3D 星图，另一个显示「宇宙讯息」列表；
星图上可显示尚未发现的宇宙讯息。

**数据来源**：见 `SAVE-EXTRACT.md §宇宙讯息`。坐标是游戏内置常量（21 条），
不需要从存档读；存档只提供「是否已发现」。

**Tab 结构**（`index.html`）：

- `<nav id="tabs">` 两个按钮（`data-tab="map"|"cosmic"`），选中态 `.active` + 下划线
- `<main id="pane-map">` 原表格 + 3D；`<main id="pane-cosmic">` 讯息列表
- 切换用 `.hidden { display: none !important }`

**关键实现：切页时同步 3D 启停**。`setTab()` 调 `V3D.setActive(currentTab === 'map' && !off)`。
切到讯息页时渲染循环完全停（实测 0 帧/秒），切回恢复（144 帧/秒）。
不加这句就会复现 §11 的卡顿问题——只是这次是「切到别的页签」而非「关 3D」。

**星图三态开关**（`#f-cosmic`，选择结果存 `localStorage.cosmicMode`）：

| 值 | 含义 | 可见子对象（21 条全未发现时） |
|---|---|---|
| `off`（默认） | 不显示 | 0 |
| `undiscovered` | 只显示未发现 | 63 = 21 条 × 3 |
| `all` | 显示全部 | 63（有已发现时会更多） |

每条未发现讯息 = 3 个对象（品红圆环 + 青色脉冲环 + 名称标签）；
已发现 = 2 个（灰暗菱形 + 暗标签，无脉冲环）。
实测混合数据（3 已发现 / 18 未发现）：undiscovered = 54，all = 60。

**坐标换算**：`CosmicMessageProto.Position` 是 uPosition，
恒星 `position` 是 ly。星图把 ly 归一化到 `GALAXY_SPAN=90`（`k = 90 / maxDist`），
所以标记用 `kc = k / 2,400,000` 把 uPosition 直接映射到同一场景空间。
这样讯息标记与恒星、星系尺度严格一致，不需要另外对齐。

**列表页**（`#cosmic-tbl`）：

- 列：ID / 外观 / 可采集 / 坐标(ly) / 最近恒星 / 距离 / 状态
- 排序：点表头（ID、外观、可采集、最近恒星、距离、状态）
- 「隐藏已发现」勾选框默认开启（找东西时只关心剩下的）
- 摘要行显示「宇宙讯息 N 条 · 已发现 X / 未发现 Y」

**已知取舍**：

- 「外观」列按 `msgId` 在 4 种外观间轮转，**不是**玩家实际遇到的外观。
  真实外观存在存档 `doodadSaveDatas`（objKey = 1000000+对象编号），
  但对象编号→cosmicMsgProtoId 的映射需要重建整个 `doodadObjPool` 顺序，收益低。
- 显示的是**固定原型坐标**，不是当前 tick 的轨道位置。轨道半径几十~几百 u
  （相对 2,400,000 u/ly 可忽略），导航用途足够。
- `window.__COSMIC_GROUP__` 是留给回归脚本的调试挂载点。

## 13. 2026-12-09 黑洞 / 中子星重做（对照游戏渲染实现）

**问题**：3D 星图里的黑洞和中子星不如游戏里好看 —— 黑洞是一颗紫红光球，
中子星是两根实心锥形。

**逆向依据**（0.10.35.29659 反编译）

`BlackHoleHandler`（游戏里飞行接近时的黑洞 MonoBehaviour）：

```
1 个黑球（事件视界）        scale = radius × 2.2
4 层吸积盘 quad            _AcdiskRadius = 5.0 / 1.5 / 3.0 / 10.0 × radius
                           _Multiplier  = 1.6 / 22 / 4 / 0.3
4 层 ParticleSystem        _AcdiskRadius = 6 / 5 / 5 / 9 × radius
                           _Multiplier  = 5 / 4 / 7 / 5
```

shader `Universe/Black Hole Acdisk` 的 11 个属性（从 resources.assets 读出）：

```
_Multiplier / _Color / _AcdiskTex / _EventHorzRadius / _AcdiskRadius /
_AcdiskAtten / _LightCurve / _RotateSpeed / _Whirl / _Position / _Rotation
```

`NeutronStarHandler`：单层 stream mesh + 1 个 shader，参数
`_Seed = seed % 1024`、`_Multiplier = 50 × (num3 × num2)`、
`_Long = (2000, 2000, 100 × num3, 5)`、`_BlendCtrl = (6, 1, 0.5, 0.25 × num4)`，
其中 `num3 = pow(dist/1.6e6, 0.8)`、`num4 = pow(dist/1.6e6, 0.5)`（超阈值转对数）。

**贴图**：`acdisk-0..4`，5 张 1024×1024 灰度噪声（水平条纹湍流），
`_AcdiskTex` 采样后变成吸积盘的细节。已导出到 `src/DspView/lib/textures/`
（压到 512×512，合计 664 KB）。游戏内容版权归 Youthcat Studio / Gamera Game。

**Three.js 实现**

黑洞 —— 真 3D 盘 + 屏幕空间光子环：

```
球体      SphereGeometry 1.25R，纯黑（0x040206）
光子环    RingGeometry 1.25R→1.80R，每帧朝向相机
吸积盘    RingGeometry ×2，内缘 1.80R / 1.76R，外缘 3.8R / 7.2R
          倾角固定 diskNormal = (0.30, 0.90, -0.32)
```

| 游戏机制 | 实现 |
|---|---|
| `_RotateSpeed` 差速旋转 | `theta = ang + uSpeed / pow(rn, 1.15) * uTime`（开普勒式，内快外慢） |
| `_Whirl` 螺旋扭曲 | `theta += 1.6 / max(rn, 0.06)`，沿半径累积扭转形成旋臂 |
| `_AcdiskAtten` / `_LightCurve` | `pow(1-t, 2.0)` 温度分布 + `smoothstep` 两头软收 |
| `_AcdiskTex` 噪声 | 三层不同速度的极坐标采样叠加（`cos/sin` 避免接缝） |
| 多普勒增亮 | 盘面切向速度与视线点积，`0.75 + 0.45·dop + 0.30·dop³` |

光子环是**屏幕空间现象**（引力透镜把盘光弯折到球体轮廓上），所以用
`RingGeometry` 并每帧 `quaternion.copy(camera.quaternion)`，而不是球壳：

- 球壳方案在侧视时会失效 —— 正面片元全被黑球挡住（投影半径 < 球半径），
  只剩轮廓附近一条极窄的片元带，环会整个消失
- 环形面片的几何径向就是屏幕径向，分辨率不依赖网格细分
- 透视缩放仍然正确（随距离变小），不影响 3D 观感

环的形状保持**纯圆形**。试过按盘的长轴做「椭圆」和「草帽形」的径向宽度调制，
观感都不如圆环；真正的反曲（外缘鼓出再收回）需要几何边界，
靠径向亮度渐变做不出来。

中子星：

```
本体      sr = 0.75（比普通行星 1.0 还小）
喷流      CylinderGeometry，绝对长度 90、半径 0.12→0.035，青白色 0x8ceaff
磁力线    16 条偶极场线（r = L·sin²θ），随机方位角/尺度/倾角，TubeGeometry 0.045
```

**关键取值理由**

1. **行星/恒星半径**：`realRadius` 普通行星 200、气巨 800，视觉半径用 `sqrt` 压缩
   （1.0 / 2.0）。游戏 `StarData.radius` 统一为 1、`viewRadius = radius × 800`，
   星图里所有恒星一样大；但中子星真实半径只有 ~10km，视觉上远小于行星，
   所以取 0.75（白矮星 1.0）。
2. **喷流用绝对长度而非 sr 倍数**：`sr` 从 2.2 降到 0.75 后，
   `sr × 34` 实际只有 25.5，比原来的 `sr × 22 = 48.4` 还短。
   绝对长度 90 才真正贯穿视野。
3. **喷流不参与 `maxExtent`**：参与会把相机推远到上限 150，喷流反而显得短，
   而且形成「喷流变长 → 视野变大 → 喷流显短」的循环。
   让它自然延伸到画面外，与游戏一致。
4. **盘亮度压在 bloom 阈值以下**（`mult = 0.62 / 0.30`，阈值 0.95）：
   盘的峰值亮度一旦远超阈值，多级模糊会把它晕染到整个黑球上，球心就发灰了。

**踩过的坑**

1. **`Renderer` 不递归复制 lib**：`lib/textures/*.png` 一开始没被复制到 web 产物，
   贴图 404 → 改成 `SearchOption.AllDirectories` 并保持子目录结构
2. **喷流穿体**：几何要从 `sr × 1.02` 起画，否则圆柱穿过核心
3. **贴图异步加载**：`uNoise` 不能为 null（sampler2D 未绑定会崩）→
   加 1×1 中性灰兜底，加载完再重建当前恒星系换成真纹理
4. **光子环的深度测试**：开 `depthTest` 时，斜视会让环的左侧被球挡掉
   （球壳/面片转到球背后），表现为「只有半圈环」→ 关掉深度测试，
   环作为发光体始终盖在球上
5. **光子环内缘不能留暗过渡**：`rise` 用 `smoothstep(0, 0.025, t)`，
   否则球和环之间会出现一圈细暗缝

**同时移除：选中圈**

用户在黑洞画面里看到那个大圆环以为是选中框（实际是行星轨道环），
明确表示「选中圈都去掉」。于是 `applySelection()` 改成空实现，
`reticle` 精灵对象与每帧旋转一并删除。选中态改由表格行高亮体现。

> 注意：恒星系里那个大圆环是**行星轨道**（`addOrbit`），不是选中框；
> 黑洞/中子星通常只有 1 颗行星，所以看着像一个套住恒星的圈。

**验证**

- 黑洞三角度：斜视（椭圆盘 + 圆形环）、侧视（盘压成线穿过球体）、
  俯视（完整圆盘 + 圆形环），球心均为纯黑
- 中子星：喷流贯穿画面、青白色；本体小亮球；16 条紫色偶极场线
- 深链 `#star=64`（黑洞）/ `#star=63`（中子星）切换正常
- 5 张贴图全部加载，`uNoise` 均非 null
- 无页面错误

## 14. 2026-12-11 同恒星系交换规划（网页微调）

整体规划定稿后，常需要在**同一恒星系内**把某个槽换到另一颗行星（比如宇宙矩阵-0
从熔岩星挪到飓风石林星）。同系内任意挪动/交换，**总物流成本严格不变**——因为
`CostModel` 里三处距离都是「同系 = 1」：中间品槽间距离、母星进口 `ToBirth`、
氢偏好 `ToNearestGas`。所以这类微调不需要重算成本模型，只改 `planetId` 即可，
这正是可以放到网页里做的原因。

**交互**：双击规划列进入编辑态，输入框下方出现本恒星系的候选按钮（现有编辑入口的扩展，
不新增图标/列）：

```
宇宙矩阵-0        [输入框]
⇄ 白糖 飓风石林 开8 · 三色矩阵-0     ← 目标被占用 → 自动交换
⇄ 蓝红黄糖 干旱荒漠 开7 · 引力矩阵-0
→ 某某星 极寒冻土 开7 · 空星         ← 目标为空 → 直接移动
```

按钮上直接标出目标星当前占用的槽，所以**不弹确认框**，点一下就执行。
用 `mousedown`（而非 `click`）触发，避免 input 先 `blur` 又走一次文本保存。

**候选过滤**（前端只显示合规的，后端再校验一遍）：

1. 同一恒星系（成本不变的前提）
2. 非气巨/冰巨（无地表）
3. 非母星（母星系里第一个「地中海」主题行星，承担 G8 六品 + 增产剂，不参与选址）
4. 低开阔度 6 主题只允许槽数 ≥ 2 的产品组

**后端** `POST /api/swap`，`{ from: planetId, to: planetId }`：

- 校验上述 4 条 + 源行星必须有槽 + from ≠ to，逐条返回明确原因
- `to` 上有槽 → 两者交换；`to` 为空 → 单向移动
- 交换字段：`plan.slots[]` 的 `planetId / planet / theme`
- **同步 `plan.phase1.planets`**：`planetId` 在 {from,to} 内的条目对调，同时刷新
  `planet / theme / spaceLevel / lowOpen` → 星标跟着行星走，不会丢
- 备份 `galaxy.json.bak-swap`，写回保持无 BOM
- 不动 `net`（属于槽）、不动 `plan.meta.bestCost`（成本确实没变）、
  不动 `planNote`（人工备注属于行星，不跟着槽走）

**前端刷新**：交换成功后 `reloadGalaxy()` 重新拉 `/api/galaxy` 并 `buildRows()`，
星标、自动/人工配色、规划文本全部按新数据重绘；`refillSelects()` 重建筛选下拉
（保留当前选中值），**不重复绑定**表头/输入事件（避免监听器叠加）。

**实测**（圆规座 40，seed 84272982）：

| 行星 | 交换前 | 交换后 |
|---|---|---|
| 201 绿糖 熔岩 开6 | 宇宙矩阵-0 ★ | 三色矩阵-0 ★ |
| 202 白糖 飓风石林 开8 | 三色矩阵-0 ★ | 宇宙矩阵-0 ★ |
| 204 蓝红黄糖 干旱荒漠 开7 | 引力矩阵-0 ★ | 不变 |

`bestCost` 12,610,113.8 不变、`phase1` 27 颗同步、40 槽对应 40 颗唯一行星。
拒绝路径实测：跨恒星系、气巨/冰巨、源行星无槽、同一颗星、母星 —— 均正确拦下。

**踩过的坑**：第一版后端漏了母星判定，`101 → 103（地球，地中海）` 被放行并写进了数据。
母星判定必须与 DspPlan 一致（母星系 `distanceFromBirth = 0` 里第一个「地中海」行星），
前后端都要做。
## 15. 2026-12-21 火种：告警、表格标红、火种页签

**数据**：`meta.save.tinders[]`（DspSave merge 写入），字段
`enemyId / originHive / targetHive / direction / stage / distanceLy / etaMinutes`。
`originHive / targetHive` 是太空巢穴的 hive astroId，前端换算成恒星 id 再查 `stars` 取星名：

```
starId = (hiveAstroId - 1000001) / 8 + 1      // 太空巢穴，与 HiveExtractor 一致
```

`hiveStarId()` / `hiveStarName()` 两个辅助函数。

**核对（982-Z01-210，tick 15716017）**：

| enemyId | 出发 | 目标 | 距离 | ETA |
|---|---|---|---|---|
| 42885 | 箕宿四 (58) | 室女座 55 (47) | 2.701 ly | 90.0 min |
| 43914 | 箕宿四 (58) | 天鹅座NML (44) | 3.727 ly | 124.2 min |

ETA = 距离 ÷ 1200 m/s ÷ 60（[Merge.cs](../DspSearcher/Merge.cs)），存档 `tinders.csv`
里火种自身 `uSpeed` 实测 = 1200.0000，与代码一致。ETA 是 merge 时刻的快照，不自动倒计时。

**顶部告警**（`renderAlert`）：

- 有 ETA ≤ 10 分钟的火种 → `alert danger`，列出**全部**危险火种：
  `⚠ 火种袭击：箕宿四 → 室女座 55　ETA 5 分钟　｜　箕宿四 → 天鹅座NML　ETA 8 分钟`
  （用星名，不用 hive id）
- 没有危险但还有在途 → `alert warn`：`火种在途 N 个，最近 ETA X 分钟`（不列出，后期可能几十个）
- 有火种但无 ETA → `火种在途 N 个（无 ETA 数据）`
- 无火种 → 原来的「无火种威胁 · 游戏名 tick」

**表格标红**：≤ 10 分钟火种的**目标恒星**，恒星列里的名字变红
（`td.star-frozen b.tinder-danger { color: var(--red) }`）。超过 10 分钟的「警告」不标。
实现：`tinderDangerTargets()` 返回目标恒星 id 集合，`starCellHtml()` 给 `<b>` 加类。

**火种页签**（`#tabs` 第三个 tab，`data-tab="tinder"`）：

- `#pane-tinder` → `#tinder-tbl`，列：出发恒星 / 到达恒星 / 距离（光年）/ ETA（分钟）
- 按 ETA 升序；≤ 10 分钟的行 `tr.danger` 整行红色
- 摘要：`在途火种 N 个 · 最近 ETA X 分钟（目标星）`；无火种/未融合存档有提示
- `setTab` 扩展为 `map / cosmic / tinder`；火种页同样停 3D（`V3D.setActive(false)`）
- 初始化：`initTinders()` 在 `initTabs()` 之前；`reloadGalaxy()` 后也重绘
- 表格无排序（按 ETA 排）

实测：把 ETA 临时改成 5 / 8 分钟 → 告警列出两条、两个目标恒星名标红、火种页两行 danger；
只改一个（5 / 124.2）→ 只列一个、只标红一个；恢复 90 / 124.2 → 回到 warn 汇总、无标红。
## 16. 2026-12-21 修复：宇宙讯息标记在恒星系视图也显示

**现象**：星图上叠加的宇宙讯息标记（`groupCosmic`：光环/脉冲/标签）切到恒星系视图后仍然可见。

**根因**：`applyCosmicMode()` 只判断 `cosmicMode !== 'off'`，没判断当前视图；
`showSystem()` 只隐藏了 `groupGalaxy`，没有隐藏 `groupCosmic`；`showGalaxy()` 返回时也没重新应用。

**修复**（star3d.js）：

- `applyCosmicMode()`：`groupCosmic.visible = cosmicMode !== 'off' && view === 'galaxy'`
  —— 宇宙讯息只在星系视图（星图）显示
- `showSystem()`：设置 `view = 'system'` 后调 `applyCosmicMode()` → 隐藏
- `showGalaxy()`：设置 `view = 'galaxy'` 后调 `applyCosmicMode()` → 按当前模式恢复
- 恒星系视图里切换 `#f-cosmic` 三态：仍保持隐藏（`applyCosmicMode` 里 view 条件兜底）

**验证**（浏览器，`window.__COSMIC_GROUP__.visible`）：

| 操作 | mode | visible |
|---|---|---|
| 星系视图，选「显示全部」 | all | true |
| 双击行星进恒星系视图 | all | false |
| 恒星系视图里切「只显示未发现」 | undiscovered | false |
| ESC 返回星系视图 | undiscovered | true |
| 整页加载 `#star=2` 深链（直接进恒星系） | undiscovered | false |
| 深链后 ESC 返回星系 | undiscovered | true |

注：同页内只改 `location.hash` 不会重跑启动脚本（深链进入需整页加载）。