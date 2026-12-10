using System;
using System.IO;
using System.Reflection;

namespace DspCore
{
    /// <summary>游戏目录引导：发布包不含游戏程序集（版权受限），运行时从用户指定的
    /// 游戏安装目录按需加载 Assembly-CSharp.dll / UnityEngine.*。
    ///
    /// 查找顺序（首个命中生效）：
    ///   1. 环境变量 DSP_GAME_DIR
    ///   2. 程序目录下 game-dir.txt 的内容（一行路径）
    ///   3. 程序目录向上最多 4 层，找 DSPGAME_Data\Managed
    ///   4. 常见 Steam 安装位置
    ///
    /// 找不到时**不抛异常**，由调用方给出可读提示并引导用户配置。</summary>
    public static class GameAssemblies
    {
        static string _managedDir;
        static bool _hooked;
        static readonly object _hookLock = new object();

        /// <summary>已解析到的 Managed 目录；未找到为 null。</summary>
        public static string ManagedDir
        {
            get
            {
                if (_managedDir != null) return _managedDir;
                _managedDir = ResolveManagedDir();
                return _managedDir;
            }
        }

        /// <summary>配置是否有效（能找到 Assembly-CSharp.dll）。</summary>
        public static bool IsAvailable =>
            ManagedDir != null && File.Exists(Path.Combine(ManagedDir, "Assembly-CSharp.dll"));

        /// <summary>挂上程序集解析钩子（幂等）。必须在任何游戏类型被 JIT 之前调用，
        /// 因此置于入口方法中、且该入口方法自身不得引用 UnityEngine 类型。</summary>
        public static void Hook()
        {
            if (_hooked) return;
            lock (_hookLock)
            {
                if (_hooked) return;
                AppDomain.CurrentDomain.AssemblyResolve += OnResolve;
                _hooked = true;
            }
        }

        static Assembly OnResolve(object sender, ResolveEventArgs args)
        {
            string dir = ManagedDir;
            if (dir == null) return null;
            string file = Path.Combine(dir, new AssemblyName(args.Name).Name + ".dll");
            if (!File.Exists(file)) return null;
            try { return Assembly.LoadFrom(file); }
            catch { return null; }
        }

        static string ResolveManagedDir()
        {
            foreach (string candidate in Candidates())
            {
                if (string.IsNullOrWhiteSpace(candidate)) continue;
                string dir = candidate.Trim().Trim('"');
                if (dir.EndsWith("Managed", StringComparison.OrdinalIgnoreCase) && Directory.Exists(dir))
                    return dir;
                string managed = Path.Combine(dir, "DSPGAME_Data", "Managed");
                if (File.Exists(Path.Combine(managed, "Assembly-CSharp.dll")))
                    return managed;
            }
            return null;
        }

        static System.Collections.Generic.IEnumerable<string> Candidates()
        {
            // 1) 环境变量
            yield return Environment.GetEnvironmentVariable("DSP_GAME_DIR");

            // 2) 程序目录下 game-dir.txt（用户手动写的一行路径，发布包首选方式）
            string baseDir = AppContext.BaseDirectory;
            string cfg = Path.Combine(baseDir, "game-dir.txt");
            if (File.Exists(cfg))
            {
                string line = null;
                try { line = File.ReadAllLines(cfg)[0]; } catch { }
                yield return line;
            }

            // 3) 程序目录向上找（开发态：bin 在仓库内）
            var d = new DirectoryInfo(baseDir);
            for (int i = 0; i < 4 && d != null; i++, d = d.Parent)
                yield return d.FullName;

            // 4) 常见安装位置
            foreach (var drive in new[] { "C", "D", "E", "F", "G" })
            {
                yield return drive + @":\software\Steam\steamapps\common\Dyson Sphere Program";
                yield return drive + @":\Program Files (x86)\Steam\steamapps\common\Dyson Sphere Program";
                yield return drive + @":\SteamLibrary\steamapps\common\Dyson Sphere Program";
                yield return drive + @":\Games\Steam\steamapps\common\Dyson Sphere Program";
            }
        }

        /// <summary>把游戏目录写入程序目录下 game-dir.txt（供 --set-game-dir 使用）。</summary>
        public static bool SaveGameDir(string gameDir)
        {
            try
            {
                if (string.IsNullOrWhiteSpace(gameDir)) return false;
                string dir = gameDir.Trim().Trim('"');
                // 允许直接传 ...\DSPGAME_Data\Managed
                if (dir.EndsWith("Managed", StringComparison.OrdinalIgnoreCase))
                    dir = Path.GetDirectoryName(Path.GetDirectoryName(dir));
                if (!File.Exists(Path.Combine(dir, "DSPGAME_Data", "Managed", "Assembly-CSharp.dll")))
                    return false;
                File.WriteAllText(Path.Combine(AppContext.BaseDirectory, "game-dir.txt"), dir);
                _managedDir = null;
                return true;
            }
            catch { return false; }
        }

        /// <summary>给用户的统一缺失提示（不抛异常，返回可读文案）。</summary>
        public static string MissingMessage()
        {
            return
                "找不到戴森球计划的游戏程序集（Assembly-CSharp.dll）。" + Environment.NewLine +
                Environment.NewLine +
                "本发布包出于版权原因不包含游戏文件，需要指向你自己的游戏安装目录。" + Environment.NewLine +
                "游戏目录形如： <Steam 库>\\steamapps\\common\\Dyson Sphere Program" + Environment.NewLine +
                "其下应有： DSPGAME_Data\\Managed\\Assembly-CSharp.dll" + Environment.NewLine +
                Environment.NewLine +
                "三种配置方式（任选其一）：" + Environment.NewLine +
                "  1) 设置环境变量 DSP_GAME_DIR 指向游戏目录" + Environment.NewLine +
                "  2) 运行  DspSearcher --set-game-dir \"<游戏目录>\"   写入程序目录下 game-dir.txt" + Environment.NewLine +
                "  3) 手动在程序目录新建 game-dir.txt，第一行写游戏目录" + Environment.NewLine +
                Environment.NewLine +
                "查找过的位置：" + Environment.NewLine + LastCandidates();
        }

        /// <summary>控制台按 UTF-8 输出（.NET Framework 默认代码页会把中文打成乱码）。
        /// 控制台已被重定向（无窗口 headless）时忽略异常。</summary>
        public static void SetupConsole()
        {
            try { Console.OutputEncoding = System.Text.Encoding.UTF8; } catch { }
        }

        static string LastCandidates()
        {
            var sb = new System.Text.StringBuilder();
            int n = 0;
            foreach (string c in Candidates())
            {
                if (string.IsNullOrWhiteSpace(c)) continue;
                sb.Append("  - ").AppendLine(c.Trim());
                if (++n >= 6) { sb.AppendLine("  ..."); break; }
            }
            return sb.ToString().TrimEnd();
        }
    }
}
