using System;
using System.Collections.Generic;
using System.IO;
using System.Net;
using System.Text;
using System.Threading;
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;

namespace DspView;

/// <summary>本地 HTTP：静态文件 + GET /api/galaxy + POST /api/notes（保存行星规划文本）。</summary>
public sealed class Api
{
    readonly string _webDir;
    readonly string _galaxyPath;
    readonly HttpListener _listener = new();
    readonly object _writeLock = new();
    Thread _thread;

    static readonly HashSet<string> AllowedExt = new(StringComparer.OrdinalIgnoreCase)
        { ".html", ".js", ".css", ".png", ".svg", ".ico", ".json" };
    static readonly Dictionary<string, string> Mime = new(StringComparer.OrdinalIgnoreCase)
    {
        [".html"] = "text/html; charset=utf-8",
        [".js"] = "application/javascript; charset=utf-8",
        [".css"] = "text/css; charset=utf-8",
        [".json"] = "application/json; charset=utf-8",
        [".png"] = "image/png",
        [".svg"] = "image/svg+xml",
        [".ico"] = "image/x-icon",
    };

    public Api(string webDir, string galaxyPath, int port)
    {
        _webDir = Path.GetFullPath(webDir);
        _galaxyPath = Path.GetFullPath(galaxyPath);
        _listener.Prefixes.Add($"http://localhost:{port}/");
    }

    public void Start()
    {
        _listener.Start();
        _thread = new Thread(Loop) { IsBackground = true, Name = "dspview-http" };
        _thread.Start();
    }

    public void Stop()
    {
        try { _listener.Stop(); } catch { }
        try { _listener.Close(); } catch { }
    }

    void Loop()
    {
        while (_listener.IsListening)
        {
            HttpListenerContext ctx;
            try { ctx = _listener.GetContext(); }
            catch (HttpListenerException) { break; }
            catch (ObjectDisposedException) { break; }
            catch (InvalidOperationException) { break; }
            ThreadPool.QueueUserWorkItem(_ => { try { Handle(ctx); } catch { } });
        }
    }

    void Handle(HttpListenerContext ctx)
    {
        try
        {
            string path = ctx.Request.Url.AbsolutePath;
            if (ctx.Request.HttpMethod == "GET" && path == "/api/galaxy")
            {
                Send(ctx, File.ReadAllBytes(_galaxyPath), "application/json; charset=utf-8");
                return;
            }
            if (ctx.Request.HttpMethod == "POST" && path == "/api/notes")
            {
                HandleNotes(ctx);
                return;
            }
            if (ctx.Request.HttpMethod == "POST" && path == "/api/swap")
            {
                HandleSwap(ctx);
                return;
            }
            if (ctx.Request.HttpMethod == "GET")
            {
                ServeStatic(ctx, path);
                return;
            }
            ctx.Response.StatusCode = 405;
            ctx.Response.Close();
        }
        catch (Exception e)
        {
            try { SendText(ctx, 500, "ERROR: " + e.Message); } catch { }
        }
    }

    void ServeStatic(HttpListenerContext ctx, string path)
    {
        if (path == "/") path = "/index.html";
        string rel = Uri.UnescapeDataString(path).TrimStart('/').Replace('/', Path.DirectorySeparatorChar);
        string full = Path.GetFullPath(Path.Combine(_webDir, rel));
        if (!full.StartsWith(_webDir, StringComparison.OrdinalIgnoreCase) || !File.Exists(full))
        {
            SendText(ctx, 404, "not found");
            return;
        }
        string ext = Path.GetExtension(full);
        if (!AllowedExt.Contains(ext))
        {
            SendText(ctx, 403, "forbidden");
            return;
        }
        Send(ctx, File.ReadAllBytes(full), Mime.TryGetValue(ext, out var m) ? m : "application/octet-stream");
    }

    void HandleNotes(HttpListenerContext ctx)
    {
        string body;
        using (var sr = new StreamReader(ctx.Request.InputStream, Encoding.UTF8)) body = sr.ReadToEnd();
        JObject req;
        try { req = JObject.Parse(body); }
        catch { SendJson(ctx, new { ok = false, errors = new[] { "JSON 解析失败" } }); return; }

        if (req["notes"] is not JObject notes)
        {
            SendJson(ctx, new { ok = false, errors = new[] { "缺少 notes 对象" } });
            return;
        }

        var errors = new List<string>();
        lock (_writeLock)
        {
            var root = JObject.Parse(File.ReadAllText(_galaxyPath));
            var planets = new Dictionary<int, JObject>();
            foreach (var st in root["stars"])
                foreach (var pl in st["planets"])
                    planets[pl.Value<int>("id")] = (JObject)pl;

            int applied = 0;
            foreach (var p in notes.Properties())
            {
                if (!int.TryParse(p.Name, out int pid) || !planets.TryGetValue(pid, out var pl))
                {
                    errors.Add($"行星不存在: {p.Name}");
                    continue;
                }
                string text = p.Value?.ToString() ?? "";
                if (text.Length > 200) text = text.Substring(0, 200);
                pl["planNote"] = text;
                applied++;
            }
            if (errors.Count == 0)
            {
                File.Copy(_galaxyPath, _galaxyPath + ".bak-note", true);
                File.WriteAllText(_galaxyPath, root.ToString(Formatting.Indented), new UTF8Encoding(false));
            }
            Console.WriteLine($"[api] notes: {applied} 条{(errors.Count > 0 ? "，失败 " + errors.Count : "")}");
        }
        SendJson(ctx, new { ok = errors.Count == 0, errors });
    }

    /// <summary>低开阔度主题：只能承担槽数 ≥ 2 的产品组（与 DspPlan 的规则一致）。</summary>
    static readonly HashSet<string> LowOpenThemes = new()
        { "海洋丛林", "樱林海", "潘多拉沼泽", "草原", "水世界", "热带草原" };

    /// <summary>
    /// 同恒星系内交换两颗行星的规划（成本严格不变：同系距离恒为 1 趟）。
    /// POST { from: planetId, to: planetId }
    /// - to 上有槽则自动交换；to 为空则直接移动
    /// - 同步 planet.phase1.planets，星标跟着 planetId 走
    /// </summary>
    void HandleSwap(HttpListenerContext ctx)
    {
        string body;
        using (var sr = new StreamReader(ctx.Request.InputStream, Encoding.UTF8)) body = sr.ReadToEnd();
        JObject req;
        try { req = JObject.Parse(body); }
        catch { SendJson(ctx, new { ok = false, errors = new[] { "JSON 解析失败" } }); return; }

        int from, to;
        try
        {
            from = req.Value<int>("from");
            to = req.Value<int>("to");
        }
        catch { SendJson(ctx, new { ok = false, errors = new[] { "缺少 from / to（行星 id）" } }); return; }

        if (from == to) { SendJson(ctx, new { ok = false, errors = new[] { "源与目标是同一颗行星" } }); return; }

        var errors = new List<string>();
        string movedFrom = null, movedTo = null;
        lock (_writeLock)
        {
            var root = JObject.Parse(File.ReadAllText(_galaxyPath));

            // 行星索引 + 恒星系
            var planets = new Dictionary<int, JObject>();
            var starOf = new Dictionary<int, int>();
            foreach (var st in root["stars"])
                foreach (var pl in st["planets"])
                {
                    int pid = pl.Value<int>("id");
                    planets[pid] = (JObject)pl;
                    starOf[pid] = st.Value<int>("id");
                }

            if (!planets.ContainsKey(from)) { SendJson(ctx, new { ok = false, errors = new[] { $"行星不存在: {from}" } }); return; }
            if (!planets.ContainsKey(to)) { SendJson(ctx, new { ok = false, errors = new[] { $"行星不存在: {to}" } }); return; }

            if (starOf[from] != starOf[to])
            {
                SendJson(ctx, new { ok = false, errors = new[] { "只能在同一恒星系内调整（跨系会改变物流成本，请用 DspPlan 重跑）" } });
                return;
            }

            // 目标行星是否可建：气巨/冰巨无地表
            if (planets[to].Value<bool>("isGasGiant"))
            {
                SendJson(ctx, new { ok = false, errors = new[] { $"目标行星是气巨/冰巨，无法建厂: {to}" } });
                return;
            }

            // 母星保护区：母星（出生点）承担 G8 六品 + 增产剂，不参与选址
            // 判定与 DspPlan 一致：母星系（distanceFromBirth = 0）里第一个主题为「地中海」的行星
            int birthPlanetId = -1;
            foreach (var st in root["stars"])
            {
                if (Math.Abs(st.Value<double?>("distanceFromBirth") ?? -1) > 1e-9) continue;
                foreach (var pl in st["planets"])
                    if ((pl.Value<string>("themeName") ?? "") == "地中海") { birthPlanetId = pl.Value<int>("id"); break; }
                break;
            }
            if (to == birthPlanetId)
            {
                SendJson(ctx, new { ok = false, errors = new[] { $"目标行星是母星，不参与选址: {to}" } });
                return;
            }
            if (from == birthPlanetId)
            {
                SendJson(ctx, new { ok = false, errors = new[] { $"母星上的槽不可移动: {from}" } });
                return;
            }

            if (root["plan"] is not JObject plan || plan["slots"] is not JArray slots)
            {
                SendJson(ctx, new { ok = false, errors = new[] { "galaxy.json 没有 plan.slots" } });
                return;
            }

            // 找 from / to 上的槽
            JObject slotFrom = null, slotTo = null;
            foreach (var s in slots)
            {
                int pid = s.Value<int>("planetId");
                if (pid == from) slotFrom = (JObject)s;
                else if (pid == to) slotTo = (JObject)s;
            }
            if (slotFrom == null)
            {
                SendJson(ctx, new { ok = false, errors = new[] { $"源行星上没有规划槽: {from}" } });
                return;
            }

            // 低开阔度约束：单槽组不能放低开阔度行星
            var groupCounts = new Dictionary<string, int>();
            foreach (var s in slots)
            {
                string g = s.Value<string>("group") ?? "";
                groupCounts[g] = groupCounts.GetValueOrDefault(g) + 1;
            }
            void CheckLowOpen(JObject slot, int pid)
            {
                string theme = planets[pid].Value<string>("themeName") ?? "";
                string g = slot.Value<string>("group") ?? "";
                if (LowOpenThemes.Contains(theme) && groupCounts.GetValueOrDefault(g) < 2)
                    errors.Add($"{theme} 是低开阔度主题，只能承担多基地产品（{g} 只有 {groupCounts.GetValueOrDefault(g)} 槽）");
            }
            CheckLowOpen(slotFrom, to);
            if (slotTo != null) CheckLowOpen(slotTo, from);
            if (errors.Count > 0) { SendJson(ctx, new { ok = false, errors }); return; }

            var pFrom = planets[from];
            var pTo = planets[to];

            // 记录槽名（供前端提示）
            movedFrom = slotFrom.Value<string>("id");
            movedTo = slotTo?.Value<string>("id");

            // 交换（或单向移动）槽在行星上的归属
            void Bind(JObject slot, JObject planet)
            {
                slot["planetId"] = planet.Value<int>("id");
                slot["planet"] = planet.Value<string>("name");
                slot["theme"] = planet.Value<string>("themeName");
            }
            if (slotTo != null) { Bind(slotFrom, pTo); Bind(slotTo, pFrom); }
            else Bind(slotFrom, pTo);

            // 同步一期：planetId 跟着换（星标随行星走）
            if (plan["phase1"] is JObject p1 && p1["planets"] is JArray p1planets)
            {
                foreach (var e in p1planets)
                {
                    int pid = e.Value<int>("planetId");
                    if (pid == from || pid == to)
                    {
                        int np = pid == from ? to : from;
                        e["planetId"] = np;
                        e["planet"] = planets[np].Value<string>("name");
                        e["theme"] = planets[np].Value<string>("themeName");
                        e["spaceLevel"] = planets[np]["spaceLevel"]?.Value<int>() ?? 0;
                        e["lowOpen"] = LowOpenThemes.Contains(planets[np].Value<string>("themeName") ?? "");
                        e["dist"] = planets[np].Value<double?>("dist") ?? e["dist"]?.Value<double>() ?? 0;
                    }
                }
            }

            File.Copy(_galaxyPath, _galaxyPath + ".bak-swap", true);
            File.WriteAllText(_galaxyPath, root.ToString(Formatting.Indented), new UTF8Encoding(false));
            Console.WriteLine($"[api] swap: {from}↔{to}  {movedFrom}{(movedTo != null ? " ⇄ " + movedTo : " → 空星")}");
        }

        SendJson(ctx, new
        {
            ok = true,
            from, to,
            slotFrom = movedFrom,
            slotTo = movedTo,
            swapped = movedTo != null,
            note = "同恒星系交换，总物流成本不变"
        });
    }

    static void Send(HttpListenerContext ctx, byte[] data, string contentType)
    {
        ctx.Response.ContentType = contentType;
        ctx.Response.ContentLength64 = data.Length;
        ctx.Response.OutputStream.Write(data, 0, data.Length);
        ctx.Response.Close();
    }

    static void SendJson(HttpListenerContext ctx, object o) =>
        Send(ctx, Encoding.UTF8.GetBytes(JsonConvert.SerializeObject(o)), "application/json; charset=utf-8");

    static void SendText(HttpListenerContext ctx, int code, string text)
    {
        ctx.Response.StatusCode = code;
        Send(ctx, Encoding.UTF8.GetBytes(text), "text/plain; charset=utf-8");
    }
}
