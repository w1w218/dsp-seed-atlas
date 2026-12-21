/* 星系浏览器 —— 表格 + 3D 星系图 + 规划编辑 */
(() => {
  'use strict';

  // ============ 常量 ============
  const VEINS = [
    [1, '铁'], [2, '铜'], [3, '硅'], [4, '钛'], [5, '石'], [6, '煤'], [7, '油'],
    [8, '可燃冰'], [9, '金伯利'], [10, '分形硅'], [11, '有机晶'], [12, '光栅石'],
    [13, '刺笋'], [14, '单极磁'],
  ];
  // 恒星本体/光晕颜色（按光谱；星系视图是暗底亮点，需要饱和色相）
  const SPECTR_COLOR = {
    O: 0x66c8ff, B: 0x9fc0ff, A: 0xdfe8ff, F: 0xfff2d8, G: 0xffd75e, K: 0xff9d4d, M: 0xff6b3d,
  };
  // 行星颜色（按 EPlanetType；注意游戏拼写是 Vocano 不是 Lava）
  const PLANET_COLOR = {
    Gas: 0x7fe0b0, Vocano: 0xe0663f, Lava: 0xe0663f, Ocean: 0x35b8c8, Desert: 0xd8a878, Ice: 0xcfe8f5,
  };

  // ============ 尺寸体系（世界单位；轨道归一化到 46）============
  // 游戏 realRadius = radius×scale：普通行星 200×1=200，气巨 80×10=800
  const realRadius = pl => (pl.isGasGiant ? (pl.radius || 80) * 10 : (pl.radius || 200));
  // 视觉半径用 sqrt 压缩：普通行星 1.0、气巨 2.0（真实 200/800 的 1:4 压成 1:2，避免内圈行星互相吃掉）
  const planetRadius = pl => Math.sqrt(realRadius(pl) / 200);
  const starRadius = (lum, st) => {
    if (st.type === 'BlackHole') return 2.0;
    if (st.type === 'NeutronStar') return 2.2;
    if (st.type === 'WhiteDwarf') return 2.6;
    const base = 3.2 + Math.log10(Math.max(0.005, lum || 1) + 1) * 1.2;   // G≈3.56 O≈4.7
    return st.type === 'GiantStar' ? base * 2.4 : base;                  // 巨星明显更大
  };
  const MOON_RADIUS = 0.45;
  const ORBIT_COLOR = 0x2f8f8f;

  // ============ 状态 ============
  let G = null;               // galaxy.json
  let ROWS = [];              // 扁平行星行
  let VIEW = [];              // 当前筛选结果
  let sortKey = 'dist', sortDir = 1;   // 默认按距离升序
  let selectedPid = null;
  const isHttp = location.protocol === 'http:' || location.protocol === 'https:';

  // ============ 格式化 ============
  const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const fmtAmt = n => {
    if (!n) return '';
    if (n >= 1e8) return (n / 1e8).toFixed(2) + '亿';
    if (n >= 1e4) return (n / 1e4).toFixed(1) + '万';
    return String(n);
  };
  const fmtInt = n => (!n ? '' : n.toLocaleString('en-US'));
  const OIL_DIV = 25000;   // 油：amount / 25000 = 流速 /s（SAVE-FORMAT 口径）
  const veinCell = (v, t) => {
    if (!v) return '';
    let planned = v.plannedAmount || 0;      // 已规划采集（有采矿机，蓝）
    let unplanned = v.unplannedAmount || 0;  // 未规划采集（无采矿机，绿=开采潜力）
    const isOil = t === 7;
    const f = n => (isOil ? (n / OIL_DIV).toFixed(2) : fmtAmt(n));
    const u = isOil ? '/s' : '';
    if (!planned && !unplanned) {
      // 非工厂口径（存档矿组 / 模型推算）没有采矿机信息 → 整块储量计入未规划
      if (v.amountSource === 'factory') return '';   // 工厂口径且都为 0 = 已采空
      const amt = v.currentAmount || v.initialAmount || 0;
      if (!amt) return '';
      // 模型推算（未探索行星）：白色，区别于存档实测
      const cls = v.amountSource === 'model' ? 'calc' : 'un';
      return `<span class="${cls}">${f(amt)}${u}</span>`;
    }
    // 采空预警：已规划+未规划 < 初始储量的 10% → 已规划数字标红
    const init = v.initialAmount || 0;
    const low = init > 0 && (planned + unplanned) < init * 0.1;
    const pCls = low ? 'pl low' : 'pl';
    if (planned && unplanned)
      return `<span class="${pCls}">${f(planned)}${u}</span>/<span class="un">${f(unplanned)}${u}</span>`;
    if (planned) return `<span class="${pCls}">${f(planned)}${u}</span>`;
    return `<span class="un">${f(unplanned)}${u}</span>`;
  };
  // 气巨/冰巨气体：每采集站速率 × 40 站 × 60s → /min
  const gasRate = (r, itemId) => {
    const g = r.pl.gas;
    if (!g || !g.items) return 0;
    const i = g.items.indexOf(itemId);
    return i < 0 ? 0 : g.speeds[i] * 40 * 60;
  };
  const gasCell = (r, itemId) => {
    const v = gasRate(r, itemId);
    return v > 0 ? Math.round(v).toLocaleString('en-US') : '';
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
  const starColor = st => {
    if (st.type === 'BlackHole') return 0xd94bff;      // 紫红光球（游戏星图观感，不是黑球）
    if (st.type === 'NeutronStar') return 0x9a86ff;    // 紫蓝
    if (st.type === 'GiantStar') {                     // 巨星按光谱：M/K 橙红，B/A/O 蓝（蓝巨星同款形状）
      return (st.spectr === 'M' || st.spectr === 'K') ? 0xff6a20 : (SPECTR_COLOR[st.spectr] ?? 0xffb070);
    }
    if (st.type === 'WhiteDwarf') return 0xeaf2ff;
    return SPECTR_COLOR[st.spectr] ?? 0xdddddd;
  };
  const remarkText = r => {
    const out = [];
    if (r.dyson) {
      const d = r.dyson;
      let s = `戴森球 ${d.layers}层`;
      if (d.built != null) s += `（空${d.empty}·建${d.built}）`;
      else if (d.building) s += `·在建${d.building}`;
      else if (d.done) s += '·完成';
      else s += '·空';
      out.push(s);
    }
    if (r.acid) out.push('硫酸');
    if (r.gas) out.push(r.collectors != null ? `采集站 ${r.collectors}/40` : '采集站 —');
    return out.join(' · ');
  };

  // ============ 列定义（24 列） ============
  const COLS = [
    { k: 'star',   t: '恒星',     w: 118, star: true, v: r => esc(r.starName), s: r => r.starName },
    { k: 'name',   t: '行星名',   w: 150, v: r => esc(r.pl.name), s: r => r.pl.name },
    { k: 'theme',  t: '主题',     w: 82,  v: r => esc(r.pl.themeName || ''), s: r => r.pl.themeName || '' },
    { k: 'space',  t: '开阔度',   w: 58, num: true, v: r => (r.pl.scanned ? (r.pl.spaceLevel ?? '—') : '—'), s: r => r.pl.spaceLevel ?? -1 },
    { k: 'plan',   t: '规划',     w: 132,
      cls: r => {
        const b = r.built ? 'built' : 'unbuilt';
        if (!r.planBase) return 'plan ' + b;          // 空单元格不参与自动/人工配色
        return 'plan ' + b + (r.manual ? ' manual' : ' auto');
      },
      tip: r => (r.slots && r.slots.length)
        ? '双击修改规划文本（留空恢复自动规划）；编辑时还可在本恒星系内换星，成本不变'
        : '双击可填写规划备注',
      v: r => esc(r.planBase) + (r.showStar ? ' <span class="p1star" title="一期规划（工具推荐，未被人工改写）">★</span>' : ''),
      s: r => r.planText, edit: true },
    { k: 'dist',   t: '距离',     w: 58, num: true, v: r => r.st.distanceFromBirth.toFixed(2), s: r => r.st.distanceFromBirth },
    { k: 'remark', t: '备注',     w: 150, v: r => esc(remarkText(r)), s: r => remarkText(r) },
    { k: 'bh',     t: '黑雾',     w: 56, num: true,
      cls: r => 'bh' + (r.hiveCount ? ' bh-' + Math.min(6, r.hiveCount) : ''),
      v: r => (r.bhCount ? r.bhCount : ''), s: r => r.bhCount },
    ...VEINS.map(([t, n]) => ({
      k: 'v' + t, t: n, w: 76, num: true,
      v: r => veinCell(r.veins[t], t),
      s: r => r.veins[t]?.currentAmount || 0,
    })),
    { k: 'h2', t: '氢/min', w: 78, num: true, v: r => gasCell(r, 1120), s: r => gasRate(r, 1120) },
    { k: 'd2', t: '重氢/min', w: 78, num: true, v: r => gasCell(r, 1121), s: r => gasRate(r, 1121) },
    { k: 'fi', t: '可燃冰气/min', w: 92, num: true, v: r => gasCell(r, 1011), s: r => gasRate(r, 1011) },
  ];

  // ============ 数据装载 ============
  async function loadData() {
    let g = null;
    if (isHttp) {
      try {
        const resp = await fetch('/api/galaxy', { cache: 'no-store' });
        if (resp.ok) g = await resp.json();
      } catch (e) { /* 回退到 galaxy-data.js */ }
    }
    if (!g) g = window.GALAXY;
    // 气巨/冰巨不可登陆 → 存档 scanned 恒 false（采集站在轨道上）；
    // 有采集站/工厂的视为已探索（否则「建了 40 个采集站却显示未探索」）
    if (g && g.stars) for (const st of g.stars) for (const p of st.planets)
      if (!p.scanned && (p.hasFactory || (p.collectors > 0))) p.scanned = true;
    return g;
  }

  function buildRows() {
    ROWS = [];
    const slotsByPlanet = {};
    ((G.plan && G.plan.slots) || []).forEach(s => {
      (slotsByPlanet[s.planetId] = slotsByPlanet[s.planetId] || []).push(s);
    });
    // 一期规划：每组只建 1 颗星（DspPlan apply 写入 plan.phase1）
    const p1map = {};
    ((G.plan && G.plan.phase1 && G.plan.phase1.planets) || []).forEach(p => {
      p1map[p.planetId] = p;
    });
    G.stars.forEach(st => {
      st.planets.forEach(pl => {
        const veins = {};
        (pl.veins || []).forEach(v => { veins[v.type] = v; });
        const slots = slotsByPlanet[pl.id] || [];
        // autoPlan = 工具算出来的规划名（槽 id）；planNote = 人工备注
        const autoPlan = slots.map(s => s.id).join(' / ');
        // 人工改写判定：planNote 非空**且与自动规划名不同**才算人工；
        // 相同时等价于没改（避免「双击后按 Enter 原样提交」被误判为人工）
        const note = pl.planNote == null ? '' : pl.planNote;
        const manual = note !== '' && note !== autoPlan;
        const p1 = p1map[pl.id];
        // ★ 只标「工具推荐且未被人工改写」的星：人工改了就不显示，清空则回落自动规划 + ★
        const showStar = !!p1 && !manual;
        const base = manual ? note : autoPlan;
        ROWS.push({
          st, pl, veins, slots,
          starName: st.name, starNo: st.id,
          autoPlan,                             // 自动规划名（清空人工输入时回落）
          manual,                               // 是否有人工备注
          planBase: base,                       // 当前显示文本（不含 ★）
          planText: showStar ? base + ' ★' : base,
          phase1: !!p1,                         // 数据事实：一期行星
          showStar,                             // 显示星号
          phase1Info: p1 || null,
          built: !!pl.hasFactory,
          bhCount: Math.max(pl.blackHoleBases || 0, pl.blackHoleBasesRelay || 0),
          hiveCount: st.hiveCount || 0,
          dyson: st.dyson || null,
          acid: pl.waterItemId === 1116,
          collectors: pl.collectors,
          gas: pl.type === 'Gas',
        });
      });
    });
  }

  // ============ 顶部预警（火种） ============
  // 太空巢穴 hive astroId → 恒星 id（与 DspCore HiveExtractor 的换算一致）
  function hiveStarId(hiveAstroId) {
    if (hiveAstroId == null) return -1;
    if (hiveAstroId >= 1000000) return Math.floor((hiveAstroId - 1000001) / 8) + 1;
    return Math.floor(hiveAstroId / 100);
  }
  function hiveStarName(hiveAstroId) {
    const st = (G.stars || []).find(s => s.id === hiveStarId(hiveAstroId));
    return st ? st.name : ('#' + hiveAstroId);
  }
  // ≤10 分钟的火种目标恒星 id 集合（表格里把恒星名标红；更远的「警告」不标）
  function tinderDangerTargets() {
    const set = new Set();
    const ts = (G.meta && G.meta.save && G.meta.save.tinders) || [];
    ts.forEach(t => { if (t.etaMinutes != null && t.etaMinutes <= 10) set.add(hiveStarId(t.targetHive)); });
    return set;
  }

  function renderAlert() {
    const el = document.getElementById('alert');
    const tinders = (G.meta && G.meta.save && G.meta.save.tinders) || [];
    if (!tinders.length) {
      el.className = 'alert ok';
      el.textContent = `无火种威胁　·　${G.meta.save ? G.meta.save.gameName + '  tick ' + G.meta.save.gameTick : '未融合存档'}`;
      return;
    }
    const withEta = tinders.filter(t => t.etaMinutes != null).sort((a, b) => a.etaMinutes - b.etaMinutes);
    const danger = withEta.filter(t => t.etaMinutes <= 10);
    if (danger.length) {
      el.className = 'alert danger';
      el.innerHTML = '⚠ 火种袭击：' + danger.map(t =>
        `${esc(hiveStarName(t.originHive))} → ${esc(hiveStarName(t.targetHive))}　ETA ${t.etaMinutes} 分钟`
      ).join('　｜　');
    } else if (withEta.length) {
      el.className = 'alert warn';
      el.textContent = `火种在途 ${withEta.length} 个，最近 ETA ${withEta[0].etaMinutes} 分钟`;
    } else {
      el.className = 'alert warn';
      el.textContent = `火种在途 ${tinders.length} 个（无 ETA 数据）`;
    }
  }

  // ============ 筛选 / 排序 / 表格 ============
  function applyFilter() {
    const q = document.getElementById('search').value.trim().toLowerCase();
    const star = document.getElementById('f-star').value;
    const theme = document.getElementById('f-theme').value;
    const onlyScanned = document.getElementById('f-scanned').checked;
    const onlyHive = document.getElementById('f-hive').checked;
    const onlyPlan = document.getElementById('f-plan').checked;
    const onlyP1 = document.getElementById('f-phase1').checked;
    const onlyDyson = document.getElementById('f-dyson').checked;

    VIEW = ROWS.filter(r => {
      if (onlyScanned && !r.pl.scanned) return false;
      if (onlyHive && !r.hiveCount) return false;
      if (onlyPlan && !r.planText) return false;
      if (onlyP1 && !r.phase1) return false;
      if (onlyDyson && !r.dyson) return false;
      if (star && String(r.starNo) !== star) return false;
      if (theme && r.pl.themeName !== theme) return false;
      if (q) {
        const hay = `${r.pl.name} ${r.starName} ${r.pl.id} ${r.planText}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    if (sortKey) {
      const col = COLS.find(c => c.k === sortKey);
      if (col && col.s) {
        VIEW.sort((a, b) => {
          const x = col.s(a), y = col.s(b);
          if (typeof x === 'number' && typeof y === 'number') return (x - y) * sortDir;
          return String(x).localeCompare(String(y), 'zh-CN') * sortDir;
        });
      }
    }
    renderTable();
  }

  /** 恒星格：rowspan = 该恒星可见行星数；1 个行星只显示名，≥2 个显示完整三行（名/类型/光度） */
  function starCellHtml(rows) {
    const st = rows[0].st;
    const danger = tinderDangerTargets().has(st.id);
    const lines = [`<b${danger ? ' class="tinder-danger"' : ''}>${esc(st.name)}</b>`];
    if (rows.length >= 2) {
      lines.push(`<span class="dim">${esc(starTypeText(st))}</span>`);
      if (st.luminosity) lines.push(`<span class="dim">${st.luminosity.toFixed(3)}</span>`);
    }
    return lines.join('<br>');
  }

  /** 按恒星分组（组内保持当前排序顺序；组顺序 = 该星首行在 VIEW 中的位置） */
  function groupView() {
    const groups = new Map();
    VIEW.forEach(r => {
      if (!groups.has(r.starNo)) groups.set(r.starNo, []);
      groups.get(r.starNo).push(r);
    });
    return [...groups.values()];
  }

  function renderTable() {
    const th = COLS.map(c =>
      `<th data-k="${c.k}" class="${c.num ? 'num' : ''}${sortKey === c.k ? ' sorted' + (sortDir < 0 ? ' desc' : '') : ''}" style="width:${c.w}px;min-width:${c.w}px;max-width:${c.w}px">${c.t}</th>`
    ).join('');
    document.querySelector('#tbl thead').innerHTML = '<tr>' + th + '</tr>';

    const body = groupView().map(rows => rows.map((r, i) => {
      const tds = COLS.map(c => {
        const cls = [c.num ? 'num' : '', c.cls ? c.cls(r) : ''].filter(Boolean).join(' ');
        if (c.star) {
          if (i > 0) return '';          // 同恒星后续行不再输出恒星格（由 rowspan 覆盖）
          return `<td data-k="star" class="star-frozen" rowspan="${rows.length}">${starCellHtml(rows)}</td>`;
        }
        const extra = c.k === 'name' ? ' name-frozen' : '';
        const tip = c.tip ? c.tip(r) : null;
        const tipAttr = tip ? ` title="${esc(tip)}"` : '';
        return `<td data-k="${c.k}" class="${cls}${extra}"${tipAttr}>${c.v(r)}</td>`;
      }).join('');
      const cs = [r.pl.scanned ? '' : 'unexplored', selectedPid === r.pl.id ? 'selected' : ''].filter(Boolean).join(' ');
      return `<tr data-pid="${r.pl.id}" class="${cs}">${tds}</tr>`;
    }).join('')).join('');
    document.querySelector('#tbl tbody').innerHTML = body;

    document.getElementById('count').textContent = `${VIEW.length} / ${ROWS.length} 行星`;
    sync3DSelection();
  }

  function initControls() {
    refillSelects();

    ['search', 'f-star', 'f-theme', 'f-scanned', 'f-hive', 'f-plan', 'f-phase1', 'f-dyson'].forEach(id => {
      const el = document.getElementById(id);
      el.addEventListener(id === 'search' ? 'input' : 'change', applyFilter);
    });
    document.querySelector('#tbl thead').addEventListener('click', e => {
      const th = e.target.closest('th');
      if (!th) return;
      const k = th.dataset.k;
      if (sortKey === k) sortDir = -sortDir;
      else { sortKey = k; sortDir = 1; }
      applyFilter();
    });
    // 行选中 / 双击进恒星系
    document.querySelector('#tbl tbody').addEventListener('click', e => {
      const tr = e.target.closest('tr');
      if (!tr) return;
      selectPlanet(+tr.dataset.pid, false);
    });
    document.querySelector('#tbl tbody').addEventListener('dblclick', e => {
      const tr = e.target.closest('tr');
      if (!tr) return;
      const pid = +tr.dataset.pid;
      const r = ROWS.find(x => x.pl.id === pid);
      if (!r) return;
      // 双击「恒星」列：进入星系视图并选中恒星本身（不选行星）
      if (e.target.closest('td[data-k="star"]')) { selectStar(r.st.id); return; }
      selectPlanet(pid, true); enterStarSystem(r.st.id, pid);
    });
    // 规划编辑
    document.querySelector('#tbl tbody').addEventListener('dblclick', e => {
      const td = e.target.closest('td.plan');
      if (!td) return;
      const tr = td.closest('tr');
      startEdit(+tr.dataset.pid, td);
    }, true);
  }

  // 根据当前 row 状态重绘规划单元格（文本 + ★）
  function paintPlanCell(td, r) {
    td.innerHTML = esc(r.planBase) +
      (r.showStar ? ' <span class="p1star" title="一期规划（工具推荐，未被人工改写）">★</span>' : '');
  }

  // 同恒星系内可交换的目标行星（成本严格不变：同系距离恒为 1 趟）
  const LOW_OPEN_THEMES = new Set(['海洋丛林', '樱林海', '潘多拉沼泽', '草原', '水世界', '热带草原']);
  // 母星：母星系（distanceFromBirth = 0）里第一个「地中海」主题的行星，不参与选址
  function birthPlanetId() {
    const bs = (G.stars || []).find(st => Math.abs(st.distanceFromBirth || 0) < 1e-9);
    if (!bs) return -1;
    const pl = (bs.planets || []).find(p => p.themeName === '地中海');
    return pl ? pl.id : -1;
  }
  function swapTargets(r) {
    if (!r.slots || !r.slots.length) return [];           // 没规划槽的行星无可交换
    const groupOf = r.slots[0].group;
    const groupCount = (G.plan.slots || []).filter(s => s.group === groupOf).length;
    const birth = birthPlanetId();
    return G.stars
      .filter(st => st.id === r.starNo)                    // 只本恒星系
      .flatMap(st => st.planets)
      .filter(pl => pl.id !== r.pl.id)
      .filter(pl => !pl.isGasGiant)                        // 气巨/冰巨无地表
      .filter(pl => pl.id !== birth)                       // 母星不参与选址
      .filter(pl => {
        // 低开阔度主题只能承担多基地产品
        if (!LOW_OPEN_THEMES.has(pl.themeName)) return true;
        return groupCount >= 2;
      })
      .map(pl => {
        const occ = ROWS.find(x => x.pl.id === pl.id);
        return { pl, occSlot: occ && occ.slots.length ? occ.slots.map(s => s.id).join(' / ') : null };
      });
  }

  function startEdit(pid, td) {
    if (td.querySelector('input')) return;
    const r = ROWS.find(x => x.pl.id === pid);
    if (!r) return;
    const old = r.planBase;              // 编辑当前显示文本（不含 ★）
    td.classList.add('editing');
    td.textContent = '';
    const inp = document.createElement('input');
    inp.value = old;
    td.appendChild(inp);

    // 同系快捷交换按钮（只在有规划槽时可换）
    const targets = swapTargets(r);
    let picks = null;
    if (targets.length) {
      picks = document.createElement('div');
      picks.className = 'swap-picks';
      targets.forEach(t => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'swap-btn';
        b.title = t.occSlot ? `与「${t.occSlot}」交换（同系，成本不变）` : '移到这颗空星（同系，成本不变）';
        b.innerHTML = (t.occSlot ? '⇄ ' : '→ ') + esc(t.pl.name) +
          ` <span class="swap-dim">${esc(t.pl.themeName || '')} 开${t.pl.spaceLevel ?? '—'}` +
          (t.occSlot ? ` · ${esc(t.occSlot)}` : ' · 空星') + '</span>';
        b.addEventListener('mousedown', ev => {
          ev.preventDefault();          // 防止 input 先 blur 触发保存
          ev.stopPropagation();
          doSwap(r, t.pl.id, td);
        });
        picks.appendChild(b);
      });
      td.appendChild(picks);
    }

    inp.focus(); inp.select();
    const paint = () => {
      td.classList.remove('editing');
      paintPlanCell(td, r);
    };
    const finish = async (commit) => {
      if (inp.dataset.done) return;
      inp.dataset.done = '1';
      const text = inp.value.trim();
      if (!commit || text === old) { paint(); return; }
      if (!isHttp) {
        alert('编辑保存需要服务模式：DspView --galaxy <json> --serve');
        paint(); return;
      }
      try {
        const resp = await fetch('/api/notes', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ notes: { [String(pid)]: text } }),
        });
        const j = await resp.json();
        if (!j.ok) throw new Error((j.errors || []).join('; ') || '保存失败');
        // 空输入 = 清空人工备注 → 回落自动规划名，星号随之恢复；
        // 输入与自动规划名相同也视作没改（与 buildRows 判定一致）
        r.pl.planNote = text;
        r.manual = text !== '' && text !== r.autoPlan;
        r.planBase = r.manual ? text : r.autoPlan;
        r.showStar = r.phase1 && !r.manual;
        r.planText = r.showStar ? r.planBase + ' ★' : r.planBase;
        paint();
        td.classList.toggle('unbuilt', !r.built);
        td.classList.toggle('built', r.built);
        // 空内容不参与自动/人工配色（与列定义的 cls 一致）
        td.classList.toggle('manual', !!r.planBase && r.manual);
        td.classList.toggle('auto', !!r.planBase && !r.manual);
      } catch (err) {
        alert('保存失败: ' + err.message);
        paint();
      }
    };
    inp.addEventListener('keydown', ev => {
      if (ev.key === 'Enter') { ev.preventDefault(); finish(true); }
      if (ev.key === 'Escape') { ev.preventDefault(); finish(false); }
    });
    inp.addEventListener('blur', () => finish(true));
  }

  // 同恒星系交换 / 移动：调后端改 plan.slots + plan.phase1，然后重载数据
  async function doSwap(r, toPid, td) {
    if (!isHttp) { alert('交换需要服务模式：DspView --galaxy <json> --serve'); return; }
    const inp = td.querySelector('input');
    if (inp) inp.dataset.done = '1';          // 阻止 blur 再走一次保存
    try {
      const resp = await fetch('/api/swap', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ from: r.pl.id, to: toPid }),
      });
      const j = await resp.json();
      if (!j.ok) throw new Error((j.errors || []).join('; ') || '交换失败');
      await reloadGalaxy();                    // 重新拉数据 → 星标/配色/规划文本全部刷新
    } catch (err) {
      alert('交换失败: ' + err.message);
      td.classList.remove('editing');
      paintPlanCell(td, r);
    }
  }

  // 重新填充两个筛选下拉框（保留当前选中值）——与 initControls 里的逻辑同源
  function refillSelects() {
    const curStar = document.getElementById('f-star').value;
    const curTheme = document.getElementById('f-theme').value;
    const stars = [...new Map(ROWS.map(r => [r.starNo, r.starName])).entries()]
      .sort((a, b) => a[0] - b[0]);
    document.getElementById('f-star').innerHTML =
      '<option value="">全部恒星</option>' + stars.map(([id, n]) => `<option value="${id}">${esc(n)}</option>`).join('');
    const themes = [...new Set(ROWS.map(r => r.pl.themeName).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'zh-CN'));
    document.getElementById('f-theme').innerHTML =
      '<option value="">全部主题</option>' + themes.map(t => `<option>${esc(t)}</option>`).join('');
    const s = document.getElementById('f-star'); if (curStar) s.value = curStar;
    const t = document.getElementById('f-theme'); if (curTheme) t.value = curTheme;
  }

  // 重新取 /api/galaxy 并重建表格（交换后调用）
  async function reloadGalaxy() {
    if (!isHttp) return;
    const resp = await fetch('/api/galaxy', { cache: 'no-store' });
    if (!resp.ok) return;
    G = await resp.json();
    if (G && G.stars) for (const st of G.stars) for (const p of st.planets)
      if (!p.scanned && (p.hasFactory || (p.collectors > 0))) p.scanned = true;
    buildRows();
    refillSelects();
    applyFilter();
    renderAlert();
    renderTinders();
    if (selectedPid != null) renderDetail(ROWS.find(x => x.pl.id === selectedPid));
  }

  // ============ 详情卡 ============
  function renderDetail(r) {
    const el = document.getElementById('detail');
    if (!r) { el.textContent = '点击行星查看详情'; return; }
    const p = r.pl;
    const veinRows = VEINS.map(([t, n]) => {
      const v = r.veins[t];
      if (!v || !v.currentAmount) return '';
      return `<span class="row">${n}: <b>${fmtAmt(v.currentAmount)}</b></span>`;
    }).filter(Boolean).join('　');
    el.innerHTML = `
      <h3>${esc(p.name)}　<span style="color:var(--fg-dim);font-weight:400">${esc(p.themeName)}</span></h3>
      <div class="row">恒星 <b>${esc(r.starName)}</b>　类型 <b>${starTypeText(r.st)}</b>　光度 <b>${r.st.luminosity.toFixed(3)}</b>　距离 <b>${r.st.distanceFromBirth.toFixed(2)} ly</b></div>
      <div class="row">开阔度 <b>${p.spaceLevel ?? '—'}</b>　${p.scanned ? '已探索' : '<span style="color:var(--fg-dim)">未探索</span>'}　规划 <b>${esc(r.planBase || '—')}</b>${r.showStar ? ' <span class="p1star">★ 一期</span>' : ''}${r.manual ? ' <span style="color:var(--fg-dim)">人工</span>' : ''}${r.built ? ' <span style="color:var(--green)">已建</span>' : ''}</div>
      ${r.phase1Info && r.phase1Info.candidates > 1
        ? `<div class="row">一期选址 <b>${r.phase1Info.candidates} 选 1</b>（同组其他星一期不建）${r.manual ? '　<span style="color:var(--fg-dim)">已人工改写，★ 暂停显示</span>' : ''}</div>` : ''}
      <div class="row">黑雾基地 <b>${r.bhCount || 0}</b>　巢穴 <b>${r.hiveCount}</b>${r.dyson ? `　戴森球 <b>${r.dyson.layers}层</b>` : ''}${r.gas ? `　采集站 <b>${r.collectors ?? '—'}/40</b>` : ''}${r.acid ? '　<b>硫酸</b>' : ''}</div>
      <div class="row">${veinRows || '无矿脉数据'}</div>`;
  }

  function selectPlanet(pid, fly) {
    selectedPid = pid;
    document.querySelectorAll('#tbl tbody tr').forEach(tr =>
      tr.classList.toggle('selected', +tr.dataset.pid === pid));
    const r = ROWS.find(x => x.pl.id === pid);
    renderDetail(r);
    const tr = document.querySelector(`#tbl tbody tr[data-pid="${pid}"]`);
    if (tr) tr.scrollIntoView({ block: 'nearest' });
    if (fly && r) {
      // 双击表格进入恒星系：若 3D 被关闭则自动打开（否则没有可看的画面）
      if (document.querySelector('main').classList.contains('no3d')) {
        localStorage.setItem('hide3d', '0');
        apply3DLayout();
      }
      enterStarSystem(r.st.id, pid);
    }
    sync3DSelection();
  }

  /** 选中恒星本身（表格双击恒星名）：清掉行星选中，进入恒星系并把选中框放在恒星上 */
  function selectStar(starId) {
    selectedPid = null;
    document.querySelectorAll('#tbl tbody tr').forEach(tr => tr.classList.remove('selected'));
    if (document.querySelector('main').classList.contains('no3d')) {
      localStorage.setItem('hide3d', '0');
      apply3DLayout();
    }
    enterStarSystem(starId, null, true);
    sync3DSelection();
  }

  // ============ 3D（渲染实现见 star3d.js；这里只做桥接）============
  let V3D = null;               // StarView3D 实例（懒创建，3D 关闭时不占资源）

  function init3D() {
    if (V3D) return;            // 幂等：重复初始化会叠加 canvas → 遮挡交互 + 撑高侧栏、挤掉详情面板
    V3D = StarView3D.create({
      host: document.getElementById('three'),
      getGalaxy: () => G,
      getRows: () => ROWS,
      onPickPlanet: pid => selectPlanet(pid, false),
      onEnterStar: (starId, pid) => enterStarSystem(starId, pid),
    });
    window.__V3D__ = V3D;      // 调试/回归脚本访问点（只读）
    // 已保存的状态是「3D 关」时：不能一开始就满速跑渲染（本函数只在需要 3D 时调用，
    // 但深链/双击跳转会先 apply3DLayout 打开，这里保持与当前布局一致）
    V3D.setActive(!document.getElementById('pane-map').classList.contains('no3d'));
    // 时间流速（行星公转 / 自转）：默认 ×20（1 现实秒 = 20 游戏秒）
    const sp = document.getElementById('speed');
    if (sp) {
      V3D.setTimeScale(+sp.value);
      sp.addEventListener('change', () => V3D.setTimeScale(+sp.value));
    }
    // 宇宙讯息标记：恢复上次选择（默认不显示）
    const fc = document.getElementById('f-cosmic');
    if (fc) {
      const saved = localStorage.getItem('cosmicMode') || 'off';
      fc.value = saved;
      V3D.setCosmicMode(saved);
      fc.addEventListener('change', () => {
        localStorage.setItem('cosmicMode', fc.value);
        V3D.setCosmicMode(fc.value);
      });
    }
    document.getElementById('legend').innerHTML =
      '<span><i class="dot" style="background:#ffe9b0"></i>恒星</span>' +
      '<span><i class="dot hive"></i>巢穴（进入恒星系后显示）</span>';
  }

  /** 应用 3D 显隐状态（关闭时表格占满全宽；打开时懒初始化） */
  function apply3DLayout() {
    const off = localStorage.getItem('hide3d') === '1';
    document.getElementById('pane-map').classList.toggle('no3d', off);
    const btn = document.getElementById('toggle3d');
    btn.classList.toggle('off', off);
    btn.textContent = off ? '3D 关' : '3D 开';
    if (off) {
      // 关键：只是 display:none 并不停渲染循环，canvas 变 0 尺寸后每帧仍在跑
      // composer.render + 标签避让，抢主线程 → 点表格有卡顿感。这里直接暂停。
      if (V3D) V3D.setActive(false);
      return;
    }
    if (!V3D) init3D();
    else V3D.setActive(true);
  }

  function init3DToggle() {
    document.getElementById('toggle3d').addEventListener('click', () => {
      localStorage.setItem('hide3d', localStorage.getItem('hide3d') === '1' ? '0' : '1');
      apply3DLayout();
    });
    apply3DLayout();
  }

  function showGalaxyView() {
    if (!V3D) return;
    V3D.showGalaxy();
    document.getElementById('hint').textContent = '双击恒星进入恒星系 · ESC 回退';
  }

  function enterStarSystem(starId, highlightPid, selectStar) {
    const st = G.stars.find(s => s.id === starId);
    if (!st || !V3D) return;
    V3D.showSystem(starId, highlightPid, !!selectStar);
    document.getElementById('hint').textContent = `${st.name}　ESC 返回星系视图 · 双击行星可聚焦`;
  }

  function sync3DSelection() { if (V3D) V3D.setSelected(selectedPid); }

  // ============ 页签（3D 星图 / 宇宙讯息 / 火种）============
  let currentTab = 'map';

  function setTab(name) {
    currentTab = (name === 'cosmic' || name === 'tinder') ? name : 'map';
    document.querySelectorAll('#tabs .tab').forEach(b =>
      b.classList.toggle('active', b.dataset.tab === currentTab));
    document.getElementById('pane-map').classList.toggle('hidden', currentTab !== 'map');
    document.getElementById('pane-cosmic').classList.toggle('hidden', currentTab !== 'cosmic');
    document.getElementById('pane-tinder').classList.toggle('hidden', currentTab !== 'tinder');
    if (currentTab === 'tinder') renderTinders();
    // 星图页才需要 3D 跑：换页时同步暂停/恢复，避免后台满速渲染（同 3D 开关那条修复）
    const off = localStorage.getItem('hide3d') === '1';
    if (V3D) V3D.setActive(currentTab === 'map' && !off);
    if (currentTab === 'map' && V3D) V3D.resize();
    localStorage.setItem('tab', currentTab);
  }

  function initTabs() {
    document.querySelectorAll('#tabs .tab').forEach(b =>
      b.addEventListener('click', () => setTab(b.dataset.tab)));
    const saved = localStorage.getItem('tab') || 'map';
    setTab(saved);
  }

  // ============ 宇宙讯息列表 ============
  let cosmicSort = { key: 'id', desc: false };

  function initCosmic() {
    const C = window.COSMIC;
    const pane = document.getElementById('pane-cosmic');
    const summary = document.getElementById('cosmic-summary');
    if (!C || !C.items) {
      summary.textContent = '当前数据未包含宇宙讯息（重新生成时给 DspView 加 --cosmic <cosmic.json>）';
      pane.classList.add('empty');
      return;
    }
    const total = C.items.length;
    const found = C.items.filter(x => x.discovered).length;
    summary.textContent = `宇宙讯息 ${total} 条 · 已发现 ${found} / 未发现 ${total - found}`;

    document.getElementById('cosmic-hide-found').addEventListener('change', renderCosmic);
    document.querySelectorAll('#cosmic-tbl thead th[data-sort]').forEach(th => {
      th.addEventListener('click', () => {
        const k = th.dataset.sort;
        cosmicSort = { key: k, desc: cosmicSort.key === k ? !cosmicSort.desc : false };
        renderCosmic();
      });
    });
    renderCosmic();
  }

  function renderCosmic() {
    const C = window.COSMIC;
    if (!C || !C.items) return;
    const hideFound = document.getElementById('cosmic-hide-found').checked;
    const { key, desc } = cosmicSort;
    const rows = C.items
      .filter(x => !(hideFound && x.discovered))
      .slice()
      .sort((a, b) => {
        let A = a[key], B = b[key];
        if (key === 'loot') { A = a.loot || ''; B = b.loot || ''; }
        const r = typeof A === 'number' && typeof B === 'number' ? A - B : String(A).localeCompare(String(B), 'zh-CN');
        return desc ? -r : r;
      });

    const tb = document.querySelector('#cosmic-tbl tbody');
    tb.innerHTML = rows.map(x => {
      // 游戏原生 uPosition 整数（星图里显示的就是这个量值，不做换算）
      const pos = `${Math.round(x.pos[0])}, ${Math.round(x.pos[1])}, ${Math.round(x.pos[2])}`;
      const star = x.nearestStar || ('#' + x.nearestStarId);
      return `<tr class="${x.discovered ? 'found' : ''}" data-id="${x.id}">` +
        `<td>${x.id}</td>` +
        `<td>${esc(x.doodad || '')}</td>` +
        `<td class="c-loot">${esc(x.loot || '')}</td>` +
        `<td class="c-pos">${pos}</td>` +
        `<td>${esc(star)}</td>` +
        `<td class="c-ly">${x.nearestStarLy.toFixed(1)} ly</td>` +
        `<td class="c-ly c-birth">${x.toBirthStarLy.toFixed(1)} ly</td>` +
        `<td class="st">${x.discovered ? '已发现' : '未发现'}</td>` +
        `</tr>`;
    }).join('');

    // 表头箭头
    document.querySelectorAll('#cosmic-tbl thead th[data-sort]').forEach(th => {
      th.classList.toggle('sorted', th.dataset.sort === key);
      th.classList.toggle('desc', th.dataset.sort === key && desc);
    });
  }

  // proto 坐标是 uPosition（整数 8 位），换成 ly 后保留 1 位小数
  function fmtLy(u) { return (u / 2400000).toFixed(1); }

  // ============ 火种列表 ============
  function initTinders() {
    renderTinders();
  }

  function renderTinders() {
    const tinders = (G.meta && G.meta.save && G.meta.save.tinders) || [];
    const tb = document.querySelector('#tinder-tbl tbody');
    const summary = document.getElementById('tinder-summary');
    if (!tinders.length) {
      summary.textContent = (G.meta && G.meta.save) ? '当前存档无在途火种' : '未融合存档，无火种数据';
      tb.innerHTML = '';
      return;
    }
    const sorted = tinders.slice().sort((a, b) => (a.etaMinutes ?? 1e9) - (b.etaMinutes ?? 1e9));
    const near = sorted[0];
    summary.textContent = `在途火种 ${tinders.length} 个` +
      (near && near.etaMinutes != null ? ` · 最近 ETA ${near.etaMinutes} 分钟（${hiveStarName(near.targetHive)}）` : '');
    tb.innerHTML = sorted.map(t => {
      const danger = t.etaMinutes != null && t.etaMinutes <= 10;
      return `<tr${danger ? ' class="danger"' : ''}>` +
        `<td>${esc(hiveStarName(t.originHive))}</td>` +
        `<td>${esc(hiveStarName(t.targetHive))}</td>` +
        `<td class="num">${t.distanceLy != null ? t.distanceLy.toFixed(3) : '—'}</td>` +
        `<td class="num">${t.etaMinutes != null ? t.etaMinutes.toFixed(1) : '—'}</td>` +
        `</tr>`;
    }).join('');
  }

  // 版本号：由 DspView 渲染时注入 window.DSP_VERSION（源头 = Directory.Build.props 的 DspVersion）
  function initVersion() {
    const el = document.getElementById('ver');
    if (el && window.DSP_VERSION) el.textContent = 'v' + window.DSP_VERSION;
  }

  // ============ 启动 ============
  (async () => {
    G = await loadData();
    if (!G || !G.stars) {
      document.getElementById('alert').className = 'alert danger';
      document.getElementById('alert').textContent = '数据加载失败：缺少 galaxy-data.js 或服务不可用';
      return;
    }
    document.getElementById('title').textContent = `seed ${G.meta.seed}　${G.meta.save ? G.meta.save.gameName : '未融合存档'}`;
    initVersion();
    buildRows();
    renderAlert();
    initControls();
    applyFilter();
    init3DToggle();          // 内部按 localStorage 决定是否初始化 3D（幂等，不会重复创建）
    initCosmic();
    initTinders();
    initTabs();              // 放在 3D 初始化之后：切页时要能控制 V3D 启停
    window.addEventListener('keydown', e => { if (e.key === 'Escape') showGalaxyView(); });

    // 深链：#star=<id> 直接进入恒星系（便于分享/截图验证）；3D 被关闭时先打开
    const m = location.hash.match(/star=(\d+)/);
    if (m) {
      if (!V3D) { localStorage.setItem('hide3d', '0'); apply3DLayout(); }
      const pm = location.hash.match(/planet=(\d+)/);      // 可选：直接聚焦到某颗行星
      enterStarSystem(+m[1], pm ? +pm[1] : null);
    }
  })();
})();
