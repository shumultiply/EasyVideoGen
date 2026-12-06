/** 随应用安装、由内容哈希同步的媒体供应商；其余供应商文件均为用户自建。 */
export const builtInMediaProviderFiles = ["minimaxVideo.ts", "volcengineSeedance.ts", "aliyunWan.ts", "qianwenImage.ts"] as const;

export function isBuiltInMediaProvider(id: string) {
  return (builtInMediaProviderFiles as readonly string[]).includes(`${id}.ts`);
}
