// ACT: Intel 兼容包内置的 Bun 1.3.13 没有 node:worker_threads.markAsUncloneable，
// 而 undici 8 的 webidl 在模块初始化时就会取用它（new Request/FormData 等构造函数都会调用），
// 缺失会让桌面主进程在加载 undici 的瞬间抛出 TypeError 并启动失败。
// 本模块必须作为入口的第一个 import 求值；Bun >= 1.4 已带原生实现，此时不做任何改动。
const workerThreads = require("node:worker_threads") as { markAsUncloneable?: (value: object) => void };
if (typeof workerThreads.markAsUncloneable !== "function") {
  workerThreads.markAsUncloneable = () => {};
}

export {};
