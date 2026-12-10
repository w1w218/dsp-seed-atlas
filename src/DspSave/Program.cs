using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using DspCore;
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;

namespace DspSave;

/// <summary>net8 x64 存档入口（大档专用：x86 的 DspSearcher 读 900MB+ 档会 OOM）。
/// 精算仍必须走 net48 x86（浮点与游戏对齐），但存档解析/融合不涉及地形生成，走 x64 即可。
/// 用法：
///   DspSave --save &lt;dsv&gt; [--out &lt;csv&gt;] [--space 0/1] [--mine 0/1]
///   DspSave --merge &lt;dsv&gt; --galaxy &lt;galaxy.json&gt;
///   DspSave --header &lt;dsv&gt;           只读存档头，输出单行 JSON（毫秒级）
///   DspSave --cosmic &lt;dsv&gt; [--galaxy &lt;galaxy.json&gt;] [--out &lt;json&gt;]
///             宇宙讯息定位：坐标 + 最近恒星 + 是否已发现</summary>
public static class Program
{
    public static int Main(string[] args)
    {
        // 发布包不含游戏程序集（版权原因），先挂解析钩子再从用户目录按需加载。
        // 本方法只做参数分派，游戏类型一律在 RunXxx 方法里使用。
        DspCore.GameAssemblies.Hook();
        DspCore.GameAssemblies.SetupConsole();

        if (args.Length > 1 && args[0] == "--set-game-dir")
        {
            if (DspCore.GameAssemblies.SaveGameDir(args[1]))
            {
                Console.WriteLine($"已配置游戏目录：{DspCore.GameAssemblies.ManagedDir}");
                Console.WriteLine($"配置文件：{Path.Combine(AppContext.BaseDirectory, "game-dir.txt")}");
                return 0;
            }
            Console.WriteLine("配置失败：该目录下找不到 DSPGAME_Data\\Managed\\Assembly-CSharp.dll");
            Console.WriteLine($"  传入值：{args[1]}");
            return 1;
        }

        return Run(args);
    }

    static int Run(string[] args)
    {
        string save = null, galaxy = null, outCsv = null, header = null;
        bool space = true, mine = true, merge = false, cosmic = false;

        for (int i = 0; i < args.Length; i++)
        {
            switch (args[i])
            {
                case "--save": save = args[++i]; break;
                case "--merge": save = args[++i]; merge = true; break;
                case "--galaxy": galaxy = args[++i]; break;
                case "--header": header = args[++i]; break;
                case "--cosmic": save = args[++i]; cosmic = true; break;
                case "--out": outCsv = args[++i]; break;
                case "--space": space = args[++i] != "0"; break;
                case "--mine": mine = args[++i] != "0"; break;
                case "-h":
                case "--help":
                    Console.WriteLine("用法:");
                    Console.WriteLine("  DspSave --save <dsv> [--out <csv>] [--space 0/1] [--mine 0/1]");
                    Console.WriteLine("  DspSave --merge <dsv> --galaxy <galaxy.json>");
                    Console.WriteLine("  DspSave --header <dsv>");
                    Console.WriteLine("  DspSave --cosmic <dsv> [--galaxy <galaxy.json>] [--out <json>]");
                    return 0;
                default:
                    Console.WriteLine($"未知参数 {args[i]}");
                    return 2;
            }
        }

        // --header：只读头部（不加载原型表/不解析行星段），供脚本做“种子不一致”预校验
        if (header != null)
        {
            if (!File.Exists(header)) { Console.WriteLine($"存档不存在: {header}"); return 1; }
            try
            {
                using (var fs = File.OpenRead(header))
                {
                    var sd = SaveParser.ParseHeader(fs);
                    if (sd == null || !sd.headerOk)
                    {
                        // 区分“格式不兼容”与“文件太小/损坏”，避免一律抛 NRE
                        int hv = 0;
                        try
                        {
                            fs.Position = 14;
                            using (var br = new BinaryReader(fs, System.Text.Encoding.UTF8, leaveOpen: true))
                                hv = br.ReadInt32();
                        }
                        catch { }
                        string why = sd != null && !string.IsNullOrEmpty(sd.headerError) ? $"：{sd.headerError}" : "";
                        Console.WriteLine($"头部解析失败: headerVersion={hv}（当前支持 4~8）{why}");
                        return 1;
                    }
                    Console.WriteLine(JsonConvert.SerializeObject(new
                    {
                        gameName = sd.gameName,
                        seed = sd.galaxySeed,
                        starCount = sd.starCount,
                        resourceMultiplier = sd.resourceMultiplier,
                        gameTick = sd.gameTick,
                        starNameLCID = sd.starNameLCID,
                        headerVersion = sd.headerVersion,
                        isEnvDamageMode = sd.isEnvDamageMode,
                    }));
                }
                return 0;
            }
            catch (Exception ex)
            {
                Console.WriteLine($"头部解析失败: {ex.Message}");
                return 1;
            }
        }

        if (save == null) { Console.WriteLine("缺少 --save <dsv> 或 --merge <dsv>"); return 2; }
        if (!File.Exists(save)) { Console.WriteLine($"存档不存在: {save}"); return 1; }

        if (cosmic)
        {
            return RunCosmic(save, galaxy, outCsv);
        }

        // 存档解析/融合要用生成引擎（LDB 原型表 + 游戏数学），先确认游戏程序集可用
        if (!DspCore.GameAssemblies.IsAvailable)
        {
            Console.Error.WriteLine(DspCore.GameAssemblies.MissingMessage());
            return 3;
        }

        GenApi.EnsureInit();

        if (merge)
        {
            if (galaxy == null) { Console.WriteLine("--merge 需要 --galaxy <galaxy.json>"); return 2; }
            int rc = DspSearcher.Merge.Run(save, galaxy, Console.WriteLine);
            Console.WriteLine(rc == 0 ? "存档融合完成" : $"存档融合失败 rc={rc}");
            return rc;
        }

        string outPath = outCsv ?? Path.Combine(AppContext.BaseDirectory,
            $"save-{Path.GetFileNameWithoutExtension(save)}.csv");
        Console.WriteLine($"存档解析: {save} -> {outPath}");
        GenApi.ExportSave(save, outPath, space, mine);
        Console.WriteLine("存档解析完成");
        return 0;
    }

    /// <summary>--cosmic：宇宙讯息定位。坐标是游戏内置常量，无需生成引擎；
    /// 存档只用来判定“是否已发现”。</summary>
    static int RunCosmic(string save, string galaxyJson, string outJson)
    {
        string dataPath = CosmicMessageExtractor.DefaultDataPath;
        if (!File.Exists(dataPath))
        {
            Console.WriteLine($"缺少数据文件: {dataPath}");
            return 1;
        }
        CosmicMessageExtractor.Load(dataPath);

        // 恒星列表：优先 galaxy.json（含中文名），否则只有坐标
        var stars = new List<(int id, string name, double x, double y, double z)>();
        if (!string.IsNullOrEmpty(galaxyJson))
        {
            if (!File.Exists(galaxyJson)) { Console.WriteLine($"galaxy.json 不存在: {galaxyJson}"); return 1; }
            var doc = JObject.Parse(File.ReadAllText(galaxyJson));
            foreach (var s in (JArray)doc["stars"])
            {
                var pos = s["position"];
                stars.Add(((int)s["id"], (string)s["name"],
                    (double)pos["x"], (double)pos["y"], (double)pos["z"]));
            }
        }
        else
        {
            Console.WriteLine("提示：未提供 --galaxy，最近恒星名将显示为空（只有 ID 与距离）");
        }

        var history = HistoryExtractor.Find(save);
        if (history.discoveredCosmicMessages.Count == 0)
            Console.WriteLine("提示：存档中无已发现标记（21 条均未发现）");

        var items = CosmicMessageExtractor.Build(stars, history);

        Console.WriteLine($"存档: {save}");
        Console.WriteLine($"宇宙讯息 {items.Count} 条，已发现 {items.Count(x => x.discovered)} 条");
        Console.WriteLine();
        Console.WriteLine("  ID  外观        采集                          最近恒星        到该星   到出生星");
        foreach (var it in items)
        {
            string star = string.IsNullOrEmpty(it.nearestStarName) ? $"#{it.nearestStarId}" : it.nearestStarName;
            Console.WriteLine($"{it.msgId,4}  {it.doodadName,-10} {it.lootName,-28} {star,-14} {it.nearestStarDistLy,5:F1}ly {it.distanceToBirthStarLy,7:F1}ly  {(it.discovered ? "已发现" : "未发现")}");
        }

        string json = JsonConvert.SerializeObject(new
        {
            save = Path.GetFileName(save),
            discovered = items.Count(x => x.discovered),
            total = items.Count,
            items = items.Select(x => new
            {
                id = x.msgId,
                doodad = x.doodadName,
                loot = x.lootName,
                pos = new[] { x.x, x.y, x.z },
                ly = Math.Round(x.distanceToOriginLy, 2),
                toBirthStarLy = Math.Round(x.distanceToBirthStarLy, 2),
                nearestStarId = x.nearestStarId,
                nearestStar = x.nearestStarName,
                nearestStarLy = Math.Round(x.nearestStarDistLy, 2),
                discovered = x.discovered,
            }),
        }, Formatting.Indented);

        if (!string.IsNullOrEmpty(outJson))
        {
            File.WriteAllText(outJson, json);
            Console.WriteLine($"\n已写出: {outJson}");
        }
        else
        {
            Console.WriteLine();
            Console.WriteLine(json);
        }
        return 0;
    }
}
