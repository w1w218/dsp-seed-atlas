using System;
using System.IO;
using System.Text;
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;

namespace DspView;

/// <summary>把 galaxy.json 渲染为 web\ 目录（模板 + lib + galaxy-data.js）。
/// 可选 cosmic（DspSave --cosmic 的输出）一并注入 window.COSMIC。</summary>
public static class Renderer
{
    /// <summary>项目版本号，取自程序集版本（源头是 Directory.Build.props 的 DspVersion；
    /// 格式化为 Major.Minor.Patch，去掉 AssemblyVersion 补的第四段 0）。</summary>
    public static readonly string AppVersion =
        typeof(Renderer).Assembly.GetName().Version.ToString(3);

    public static string Build(string galaxyPath, string cosmicPath = null)
    {
        string jsonPath = Path.GetFullPath(galaxyPath);
        string dir = Path.Combine(Path.GetDirectoryName(jsonPath) ?? ".", "web");
        Directory.CreateDirectory(dir);
        string libOut = Path.Combine(dir, "lib");
        Directory.CreateDirectory(libOut);

        string tplDir = Path.Combine(AppContext.BaseDirectory, "Templates");
        foreach (var f in Directory.GetFiles(tplDir))
            File.Copy(f, Path.Combine(dir, Path.GetFileName(f)), true);

        string libSrc = Path.Combine(AppContext.BaseDirectory, "lib");
        // 递归复制：lib 下有 textures 子目录（吸积盘噪声贴图）
        foreach (var f in Directory.GetFiles(libSrc, "*", SearchOption.AllDirectories))
        {
            string rel = f.Substring(libSrc.Length).TrimStart(Path.DirectorySeparatorChar);
            string dst = Path.Combine(libOut, rel);
            Directory.CreateDirectory(Path.GetDirectoryName(dst));
            File.Copy(f, dst, true);
        }

        // 数据：window.GALAXY = {...};  —— file:// 下用 <script src> 加载（fetch 会被 CORS 拦）
        string json = File.ReadAllText(jsonPath);
        var sb = new StringBuilder();
        sb.Append("window.DSP_VERSION = ").Append(JsonConvert.ToString(AppVersion)).Append(";\n");
        sb.Append("window.GALAXY = ").Append(json).Append(";\n");

        if (!string.IsNullOrEmpty(cosmicPath) && File.Exists(cosmicPath))
        {
            string cj = File.ReadAllText(cosmicPath);
            sb.Append("window.COSMIC = ").Append(cj).Append(";\n");
        }
        else
        {
            sb.Append("window.COSMIC = null;\n");
        }

        File.WriteAllText(Path.Combine(dir, "galaxy-data.js"), sb.ToString(), new UTF8Encoding(false));
        return dir;
    }
}
