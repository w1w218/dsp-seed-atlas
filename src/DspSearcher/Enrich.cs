using System;
using System.Collections.Generic;
using System.IO;
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;

namespace DspSearcher
{
    /// <summary>给已有 galaxy.json 补运动学字段（3D 动画用）：
    /// planets[].orbitalPeriod（公转周期，秒）、rotationPeriod（自转周期，秒，负 = 反向自转）、obliquity（自转轴倾角，度）。
    ///
    /// 做法：读 meta.seed / starCount / resourceMultiplier / starNameLCID → 用 DspCore48 引擎重新生成同种子星系
    /// （只生成星表 + 行星层，不建模地形/矿脉，很快）→ 按行星 id 把三个字段写回。
    ///
    /// 只新增这三个字段，不改任何已有内容（plan / planNote / save / veins / 名字全部原样保留）；幂等；写前备份 .bak-enrich。</summary>
    public static class Enrich
    {
        public static int Run(string galaxyJsonPath, Action<string> log = null)
        {
            void L(string m) => log?.Invoke(m);

            if (!File.Exists(galaxyJsonPath)) { L($"galaxy.json 不存在: {galaxyJsonPath}"); return 1; }

            var root = JObject.Parse(File.ReadAllText(galaxyJsonPath));
            var meta = (JObject)root["meta"];
            if (meta == null) { L("缺少 meta 区块"); return 1; }
            int seed = meta.Value<int>("seed");
            int starCount = meta.Value<int>("starCount");
            float mult = meta.Value<float>("resourceMultiplier");
            int lcid = meta.Value<int?>("starNameLCID") ?? 2052;
            L($"补运动学字段: seed={seed} 恒星={starCount} 倍率={mult} lcid={lcid}");

            // ---- 重新生成同种子星系（只到行星层，不建模）----
            DspCore.GenApi.EnsureInit();
            var gd = new DspCore.GameDesc();
            gd.SetForNewGame(DspCore.UniverseGen.algoVersion, seed, starCount, 1, mult);
            DspCore.StarGen.StarNameLCID = lcid;
            var galaxy = DspCore.UniverseGen.CreateGalaxy(gd);
            if (galaxy == null) { L("CreateGalaxy 失败"); return 1; }

            var byId = new Dictionary<int, PlanetData>();
            foreach (var s in galaxy.stars)
                foreach (var p in s.planets)
                    byId[p.id] = p;
            L($"引擎行星数: {byId.Count}");

            // ---- 写回（只加字段）----
            int done = 0, miss = 0;
            foreach (var st in (JArray)root["stars"])
            {
                var planets = st["planets"] as JArray;
                if (planets == null) continue;
                foreach (var pj in planets)
                {
                    int id = pj.Value<int>("id");
                    if (!byId.TryGetValue(id, out var pl)) { miss++; continue; }
                    pj["orbitalPeriod"] = pl.orbitalPeriod;
                    pj["rotationPeriod"] = pl.rotationPeriod;
                    pj["obliquity"] = pl.obliquity;
                    done++;
                }
            }

            File.Copy(galaxyJsonPath, galaxyJsonPath + ".bak-enrich", true);
            File.WriteAllText(galaxyJsonPath, root.ToString(Formatting.Indented));
            L($"已写入 {done} 颗行星的 orbitalPeriod / rotationPeriod / obliquity（未匹配 {miss}）；备份 {galaxyJsonPath}.bak-enrich");
            return 0;
        }
    }
}
