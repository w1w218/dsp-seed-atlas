namespace DspPlan;

/// <summary>
/// 一期规划：整体规划（40 槽）定下来之后，每个产物组只建 1 颗行星。
///
/// - 单槽组（槽数 = 1）：唯一行星，直接选；
/// - 多槽组（槽数 ≥ 2）：挑 1 颗，该星承担该组**全部产量**（其余星一期不建）；
/// - 判据：完整物流成本最优（中间品槽间 + 母星 G8 进口 + 氢偏好），与整体规划同一套 CostModel。
///
/// 组合规模 ≤ 3 × 3 × 2^9 = 4608（当前星系），单次全量评估约 0.05 ms → 全量枚举约 0.25 s，
/// 因而不需要启发式，直接得到**精确全局最优**。
/// </summary>
static class Phase1
{
    /// <summary>一期槽与候选：每组 1 个槽。</summary>
    public sealed class Setup
    {
        public readonly List<Slot> Slots = new();       // 一期槽（净额 = 该组各槽求和）
        public readonly List<int[]> Cand = new();       // 每组候选 pool 下标（已排序去重）
        public readonly List<string> Group = new();
        public readonly List<string[]> SlotIds = new(); // 该组被合并的原槽 id
        public int ComboCount = 1;                      // 候选组合总数
    }

    public sealed class Result
    {
        public double Cost;
        public int[] Pick;          // 每组选中的 pool 下标（与 Setup.Slots 一一对应）
        public int TieCount;        // 并列最优组合数
        public bool TieBroken;      // 是否发生并列裁决
        public List<(double cost, int[] pick)> All = new();   // 全部枚举结果（升序），供诊断
    }

    /// <summary>按组聚合：一期槽净额 = 该组各槽产出/消耗逐项求和。</summary>
    public static Setup Build(List<Slot> slots, int[] layout)
    {
        var st = new Setup();
        for (int i = 0; i < slots.Count;)
        {
            string group = slots[i].Group;
            var merge = new Slot { Id = group + "-0", Group = group, Index = 0, IsMain = true };
            var ids = new List<string>();
            var cand = new List<int>();
            for (; i < slots.Count && slots[i].Group == group; i++)
            {
                var s = slots[i];
                ids.Add(s.Id);
                foreach (var (it, q) in s.Output)
                    merge.Output[it] = merge.Output.GetValueOrDefault(it) + q;
                foreach (var (it, q) in s.Consumption)
                    merge.Consumption[it] = merge.Consumption.GetValueOrDefault(it) + q;
                if (!cand.Contains(layout[i])) cand.Add(layout[i]);
            }
            cand.Sort();
            st.Slots.Add(merge);
            st.Cand.Add(cand.ToArray());
            st.Group.Add(group);
            st.SlotIds.Add(ids.ToArray());
        }
        long combo = 1;
        foreach (var c in st.Cand) combo *= Math.Max(1, c.Length);
        st.ComboCount = combo > int.MaxValue ? int.MaxValue : (int)combo;
        return st;
    }

    /// <summary>全量枚举取最优；并列时按「低开阔度少 → 开阔度高 → planetId 小」裁决。</summary>
    public static Result Solve(Setup st, CostModel model, List<Candidate> pool)
    {
        int n = st.Slots.Count;
        var cur = new int[n];
        var all = new List<(double cost, int[] pick)>();

        void Rec(int k)
        {
            if (k == n) { all.Add((model.Evaluate(cur), (int[])cur.Clone())); return; }
            foreach (var p in st.Cand[k]) { cur[k] = p; Rec(k + 1); }
        }
        Rec(0);

        all.Sort((a, b) => a.cost.CompareTo(b.cost));
        double best = all[0].cost;
        double tol = Math.Max(1e-6, Math.Abs(best) * 1e-9);
        var ties = all.Where(x => x.cost <= best + tol).ToList();

        var pick = ties[0].pick;
        if (ties.Count > 1)
        {
            pick = ties
                .OrderBy(t => t.pick.Count(pi => pool[pi].LowOpen))
                .ThenByDescending(t => t.pick.Sum(pi => pool[pi].SpaceLevel))
                .ThenBy(t => string.Join(",", t.pick.Select(pi => pool[pi].PlanetId.ToString("D10"))))
                .First().pick;
        }
        return new Result { Cost = best, Pick = pick, TieCount = ties.Count, TieBroken = ties.Count > 1, All = all };
    }

    /// <summary>单组敏感性：固定其他组在最优解上，逐个替换该组候选，看成本变化。</summary>
    public static List<(int poolIdx, double cost, double delta)> Sensitivity(
        Setup st, CostModel model, int groupIdx, int[] bestPick)
    {
        var res = new List<(int, double, double)>();
        var work = (int[])bestPick.Clone();
        foreach (var p in st.Cand[groupIdx])
        {
            work[groupIdx] = p;
            double c = model.Evaluate(work);
            res.Add((p, c, c - model.Evaluate(bestPick)));
        }
        work[groupIdx] = bestPick[groupIdx];
        return res.OrderBy(x => x.Item2).ToList();
    }
}
