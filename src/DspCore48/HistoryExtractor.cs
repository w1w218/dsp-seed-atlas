using System;
using System.Collections.Generic;
using System.IO;

namespace DspCore
{
    /// <summary>
    /// 判定「宇宙讯息是否已发现」。
    ///
    /// 原理（0.10.35.29659 反编译）：
    ///   DoodadManager.RegisterDoodadObjFounded 在玩家实际靠近/交互时调用
    ///   gameData.history.RegFeatureKey(3500000 + cosmicMsgProtoId)，
    ///   该 key 落盘在 GameHistoryData.featureKeys（HashSet&lt;int&gt;，无其他用途）。
    ///
    /// 实现取舍：不做 history 段整体顺序解析——它前面是变长的 preferences /
    /// gameAchievement，偏移随存档内容和版本漂移；实测按结构假设扫描会误命中
    /// （把浮点数据当成数组）。这里改为直接在文件里搜 3500001..3500100 的
    /// int32 小端字节。
    ///
    /// 正确性依据：3500000 号段只被该 featureKey 使用（GameHistoryData 中
    /// 3000000+ 建厂 / 2000000+ 科技 / 1000000+ 摆件各占独立号段），
    /// 且这些值以 int32 原样落盘，没有压缩或混淆。
    /// 局限：无法区分「已发现」与「历史遗留的失效标记」，也拿不到交互时间；
    /// 对「找没找到、去哪找」这个用途足够。
    /// </summary>
    public static class HistoryExtractor
    {
        public const int CosmicFeatureBase = 3500000;
        public const int CosmicFeatureMax = 3500100;

        public class HistoryInfo
        {
            /// <summary>已发现的宇宙讯息 protoId。</summary>
            public List<int> discoveredCosmicMessages = new List<int>();

            public bool IsCosmicDiscovered(int msgId)
            {
                return discoveredCosmicMessages.Contains(msgId);
            }
        }

        /// <summary>扫描存档，返回已发现的宇宙讯息。无命中时返回空集合（不是 null）。</summary>
        public static HistoryInfo Find(string path)
        {
            var info = new HistoryInfo();
            using (var fs = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite))
            {
                // 分块扫描，避免大档整读进内存
                const int BLOCK = 8 * 1024 * 1024;
                const int OVERLAP = 8;
                byte[] buf = new byte[BLOCK + OVERLAP];
                long pos = 0;
                long len = fs.Length;
                while (pos < len)
                {
                    int want = (int)Math.Min(BLOCK + OVERLAP, len - pos);
                    if (want <= 0) break;
                    fs.Seek(pos, SeekOrigin.Begin);
                    int got = 0;
                    while (got < want)
                    {
                        int n = fs.Read(buf, got, want - got);
                        if (n <= 0) break;
                        got += n;
                    }
                    if (got < 4) break;

                    // int32 天然 4 字节对齐；按 4 步进跟着文件结构走
                    for (int p = 0; p + 4 <= got; p += 4)
                    {
                        int v = BitConverter.ToInt32(buf, p);
                        if (v > CosmicFeatureBase && v <= CosmicFeatureMax)
                        {
                            int msgId = v - CosmicFeatureBase;
                            if (!info.discoveredCosmicMessages.Contains(msgId))
                                info.discoveredCosmicMessages.Add(msgId);
                        }
                    }
                    pos += BLOCK;
                }
            }
            info.discoveredCosmicMessages.Sort();
            return info;
        }
    }
}
