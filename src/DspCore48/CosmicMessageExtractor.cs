using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using Newtonsoft.Json.Linq;

namespace DspCore
{
    /// <summary>
    /// 宇宙讯息（Cosmic Message）定位。
    ///
    /// 机制（0.10.35.29659 反编译确认）：
    ///   - 坐标来自 CosmicMessageProto.Position，是**内置常量**，与种子/存档无关；
    ///   - 共 21 条 proto（ID 1~19、99、100），其中 Doodad 表里 CanBeCosmicMessage 的
    ///     只有 4 条外观（代达罗斯 / 月球残骸 / 彩虹猫 / echo），各对应一种可采集摆设；
    ///   - 玩家是否已发现：GameHistoryData.featureKeys 含 3500000 + msgId；
    ///   - 运行时位置 = center + 轨道旋转（center 取最近恒星或 birthPosition），
    ///     轨道半径几十~几百 u，相对 2400000 u/ly 可忽略，故展示用固定坐标即可。
    ///
    /// 数据来源：src/data/json/cosmic.json（由 ref/tools-extract/export_cosmic.py 生成）。
    /// </summary>
    public static class CosmicMessageExtractor
    {
        public const double U_PER_LY = 2400000.0;

        public class MessageProto
        {
            public int id;
            public string name;
            public double x, y, z;
        }

        public class DoodadProto
        {
            public int id;
            public string name;
            public bool canBeDoodad;
            public bool canBeCosmicMessage;
            public int cooldown;
            public int[] vegeIds;
            public int[] vegeCounts;
            public string[] vegeNames;
        }

        public class CosmicItem
        {
            public int msgId;
            public string protoName;        // 坐标1…坐标100（proto 名）
            public string doodadName;       // 外观名（代达罗斯/月球残骸/彩虹猫/echo）
            public string lootName;         // 可采集摆设（逗号分隔）
            public double x, y, z;          // uPosition（游戏原生刻度）
            public double distanceToOriginLy;      // 到宇宙原点
            public double distanceToBirthStarLy;   // 到出生星（恒星中心）
            public int nearestStarId;
            public string nearestStarName;
            public double nearestStarDistLy;
            public bool discovered;
        }

        /// <summary>
        /// 坐标单位（2026-12-09 校准）：
        ///   游戏星图直接显示 uPosition 原始整数，不做任何换算。
        ///   换算阈值（UIStarmap）：&lt;50 已靠近 / &lt;5000 米 / &lt;2,400,000 日距(÷40000) / 否则光年(÷2400000)。
        ///   即 1 光年 = 2,400,000 uPosition = 60 日距。
        ///   「距离 x.xx 光年」基准是玩家当前位置；本工具用固定参考点（出生星）。
        /// </summary>

        static List<MessageProto> _messages;
        static List<DoodadProto> _doodads;
        static readonly object _lock = new object();

        public static void Load(string jsonPath)
        {
            lock (_lock)
            {
                if (_messages != null) return;
                var txt = File.ReadAllText(jsonPath);
                var doc = JObject.Parse(txt);

                var msgs = new List<MessageProto>();
                foreach (var t in (JArray)doc["cosmicMessages"])
                    msgs.Add(new MessageProto
                    {
                        id = (int)t["id"],
                        name = (string)t["name"],
                        x = (double)t["pos"][0],
                        y = (double)t["pos"][1],
                        z = (double)t["pos"][2],
                    });

                var dds = new List<DoodadProto>();
                foreach (var t in (JArray)doc["doodads"])
                {
                    var d = new DoodadProto
                    {
                        id = (int)t["id"],
                        name = (string)t["name"],
                        canBeDoodad = (bool)t["canBeDoodad"],
                        canBeCosmicMessage = (bool)t["canBeCosmicMessage"],
                        cooldown = (int)t["cooldown"],
                        vegeIds = ((JArray)t["vegeIds"]).Select(v => (int)v).ToArray(),
                        vegeCounts = ((JArray)t["vegeCounts"]).Select(v => (int)v).ToArray(),
                        vegeNames = ((JArray)t["vegeNames"]).Select(v => (string)v).ToArray(),
                    };
                    dds.Add(d);
                }

                _messages = msgs;
                _doodads = dds;
            }
        }

        /// <summary>默认数据路径：程序目录下 prototypes/cosmic.json。</summary>
        public static string DefaultDataPath
        {
            get { return Path.Combine(AppContext.BaseDirectory, "prototypes", "cosmic.json"); }
        }

        public static IReadOnlyList<MessageProto> Messages { get { return _messages; } }
        public static IReadOnlyList<DoodadProto> Doodads { get { return _doodads; } }

        /// <summary>外观候选（CanBeCosmicMessage=true）。</summary>
        public static IEnumerable<DoodadProto> CosmicDoodads
        {
            get { return _doodads.Where(d => d.canBeCosmicMessage); }
        }

        /// <summary>
        /// 生成清单。stars 为 (id, name, x, y, z)（galaxy.json 的恒星，单位 ly）；
        /// history 可为 null（表示读不到已发现状态）。
        /// birthStarIndex：stars 里的出生星下标（galaxy.json 约定是 0）。
        /// </summary>
        public static List<CosmicItem> Build(
            IEnumerable<(int id, string name, double x, double y, double z)> stars,
            HistoryExtractor.HistoryInfo history,
            int birthStarIndex = 0)
        {
            if (_messages == null) throw new InvalidOperationException("CosmicMessageExtractor.Load 未调用");
            var starList = stars.ToList();
            // 外观按 msgId 轮流分配（游戏里由 msgSeed 随机选，这里只做展示参考）
            var cosmicDds = CosmicDoodads.ToList();
            var result = new List<CosmicItem>();

            foreach (var m in _messages)
            {
                var item = new CosmicItem
                {
                    msgId = m.id,
                    protoName = m.name,
                    x = m.x, y = m.y, z = m.z,
                };
                item.distanceToOriginLy = Math.Sqrt(m.x * m.x + m.y * m.y + m.z * m.z) / U_PER_LY;

                // 最近恒星（转成 uPosition 比较）
                double best = double.MaxValue;
                foreach (var s in starList)
                {
                    double sx = s.x * U_PER_LY, sy = s.y * U_PER_LY, sz = s.z * U_PER_LY;
                    double dx = m.x - sx, dy = m.y - sy, dz = m.z - sz;
                    double d2 = dx * dx + dy * dy + dz * dz;
                    if (d2 < best)
                    {
                        best = d2;
                        item.nearestStarId = s.id;
                        item.nearestStarName = s.name;
                    }
                }
                item.nearestStarDistLy = Math.Sqrt(best) / U_PER_LY;

                // 到出生星（游戏里玩家看到的距离基准；出生星在原点时 == 到原点）
                if (starList.Count > 0)
                {
                    int bi = (birthStarIndex >= 0 && birthStarIndex < starList.Count) ? birthStarIndex : 0;
                    var bs = starList[bi];
                    double bx = bs.x * U_PER_LY, by = bs.y * U_PER_LY, bz = bs.z * U_PER_LY;
                    double ex = m.x - bx, ey = m.y - by, ez = m.z - bz;
                    item.distanceToBirthStarLy = Math.Sqrt(ex * ex + ey * ey + ez * ez) / U_PER_LY;
                }
                else
                {
                    item.distanceToBirthStarLy = item.distanceToOriginLy;
                }

                var dd = cosmicDds.Count > 0
                    ? cosmicDds[(m.id - 1) % cosmicDds.Count]
                    : null;
                if (dd != null)
                {
                    item.doodadName = dd.name;
                    var parts = new List<string>();
                    for (int i = 0; i < dd.vegeNames.Length; i++)
                    {
                        int cnt = i < dd.vegeCounts.Length ? dd.vegeCounts[i] : 0;
                        parts.Add(cnt > 0 ? $"{dd.vegeNames[i]}×{cnt}" : dd.vegeNames[i]);
                    }
                    item.lootName = string.Join("、", parts);
                }

                item.discovered = history != null && history.IsCosmicDiscovered(m.id);
                result.Add(item);
            }
            return result;
        }
    }
}
