# 06 · 为什么只抽一个 seam

> DSH 把 fs / shell / network / session / subagent 全抽成了可替换的能力。我只抽了 fs 一个。这一篇讲清「抽到什么程度」这个判断是怎么做的。

## 要解决什么问题

工具需要访问外部世界：读文件、跑命令、发请求。最直接的写法：

```ts
import { readFile } from "node:fs/promises";

execute: async ({ path }) => readFile(path, "utf8")
```

能跑。但有三件事做不了：

1. **测试要碰真实文件系统**。每个用例得建临时目录、清理，还得处理 Windows 与 Linux 的路径差异。
2. **换后端要改工具代码**。想让它读远程文件（比如从对象存储拉），得改工具实现。
3. **无法限制能力范围**。想让这组工具只能读某个目录，得在工具里加判断（又回到上一个教程说的问题）。

所以需要一层抽象。问题是：**抽多少？**

## 两个极端都是错的

**抽得太少**（不抽）：上面三个问题都留着。

**抽得太多**：把 shell、network、session、time、env 全都定义成接口。听起来很"架构"，实际后果是：

- 每个接口至少要两个实现（真实 + 假），否则抽了没意义
- 接口一多，改一处要动一串
- 最终得到一个自己的 mini-framework，而这个 framework 的唯一用户是你自己

DSH 抽全套是合理的——它要让第三方插件在不改内核的前提下替换任何一层，那是平台的需求。**一个库没有这个需求。**

## 判定标准

我用三个问题筛，必须**全部**回答"是"才抽：

1. **有第二个真实实现吗？** 不是"将来可能有"，是现在就有用。
2. **它有明确的边界吗？** 接口能窄到十行以内，且语义清晰。
3. **不抽会污染工具代码吗？** 工具里会出现「这件事不该我管」的代码。

逐个过一遍候选：

| 候选 | 有第二实现 | 边界清晰 | 否则污染工具 | 结论 |
| --- | --- | --- | --- | --- |
| **fs** | 是（本地 / 只读沙箱） | 是（4 个方法） | 是（路径校验） | **抽** |
| shell | 否 | 否（pty / 超时 / 流式输出） | 否（只一个工具用） | 不抽 |
| network | 否 | 是 | 否 | 不抽 |
| session | 否 | 否（就是日志层本身） | 否 | 不抽 |
| env | 否 | 是 | 否 | 不抽 |

`fs` 是唯一三个都过的。`network` 虽然边界清晰，但 `fetch_url` 是唯一用户，抽出来只是多一层转发。

**`shell` 是最容易误抽的一个**。它看起来"显然该抽象"，但真实需求（PTY、流式 stdout、信号、超时、工作目录）会让接口膨胀到二三十行，而实现只有一个。等真出现第二个后端再抽——那时的接口会比现在拍脑袋定的更准。

## 契约

```ts
export interface FsProvider {
  read(path: string): Promise<string>;
  list(path: string): Promise<DirEntry[]>;
  search(pattern: string, path: string): Promise<SearchMatch[]>;
  exists(path: string): Promise<boolean>;
}
```

四个方法，全部只读。**没有 write / delete / mkdir。**

这不是"暂时没实现"，是刻意的：接口里没有写方法，工具就不可能写出文件，也就不会有"某个工具偷偷改了磁盘"这类问题。等真需要写的时候，加方法是个显式的、需要重新评估的决定。

这是「用类型表达约束」的一个例子——比写文档说「这个工具集是只读的」可靠得多。

## 两个实现

`LocalFs` 是真的实现，`ReadOnlyFs` 是个装饰器：

```ts
class ReadOnlyFs implements FsProvider {
  read(path) { return this.#inner.read(path); }
  // ...其余转发
}
```

**`ReadOnlyFs` 现在其实什么都没做**——因为 `FsProvider` 本来就没有写方法。它的价值在于：

1. 表达意图。拿到 `ReadOnlyFs` 的代码能看出「这是只读的」。
2. 未来加写方法时，在这里统一拦截，不用逐个工具改。

我在注释里老实写了这一点，没有假装它现在有防护作用。

## 实现里真正的难点：路径校验

这是整个 seam 里唯一有技术难度的部分。

### 第一版：字符串前缀

```ts
if (!path.startsWith(ALLOWED_ROOT)) throw new Error("不允许");
```

两个绕过方式：

- `ALLOWED_ROOT + "/../etc/passwd"` —— 前缀匹配通过，实际指向外部
- 符号链接 —— 前缀是合法路径，实际指向别处

### 最终版：先 realpath，再比对

```ts
const abs = resolve(path);
const real = await realpath(abs);   // 解掉 ../ 与符号链接
if (!roots.some((root) => isInside(real, root))) throw new PathNotAllowedError(path);
```

`realpath` 把路径解析成真实绝对路径，`../` 与符号链接都被解掉。

文件不存在时 `realpath` 会抛错，这时退化为「对父目录做 realpath」——因为工具可能要先判断「这个文件存不存在」，不能因为不存在就拒绝。

测试覆盖了三种越界：

```ts
test("只读根目录之外的路径被拒绝", ...)
test("../ 不能绕过根目录限制", ...)         // 真的写了 ../secret.txt 再尝试读
test("符号链接指向外部时被拒绝", ...)        // Windows 无权限时自动跳过
```

### `isInside` 的 Windows 陷阱

第一版：

```ts
const prefix = root.endsWith(sep) ? root : root + sep;
return p.startsWith(prefix);
```

在 Windows 上 `sep` 是 `\`，但 `allowPaths` 钩子为了跨平台会把路径归一成 `/`。于是 `D:/work/proj/a.ts` 用 `D:\work\proj\` 做前缀比较，永远不匹配。

**两个模块各自做了正确的归一化，合起来却错了。** 这是接口边界上最典型的一类 bug。

最终版两个分隔符都接受：

```ts
export function isInside(p: string, root: string): boolean {
  const norm = (s: string) => s.replace(/\\/g, "/").replace(/\/+$/, "");
  ...
}
```

这个 bug 是测试抓出来的——`isInside` 那条单测在 Linux CI 上永远绿，在 Windows 上必红。

### 另一个测试抓到的 bug

```ts
async exists(path: string): Promise<boolean> {
  try {
    await this.#resolve(path);   // 只校验路径合法
    return true;                 // <- 不存在的文件也返回 true
  } catch { return false; }
}
```

`#resolve` 只检查路径是否在允许范围内，不检查文件是否存在。所以对任意合法路径都返回 `true`。修法是解析后再 `stat` 一次。

**这个 bug 的影响**：工具会先 `exists` 判断再 `read`，判断永远成立，然后 `read` 抛错——错误信息就变成了「ENOENT」而不是「文件不存在，可用文件有…」，对模型的可操作性差很多。

## 工具怎么用 seam

```ts
export function createReadFileTool(fs: FsProvider): ToolDefinition<{ path: string }> {
  return {
    name: "read_file",
    // ...
    execute: async ({ path }) => fs.read(path),
  };
}
```

工具函数接受 `FsProvider` 而不是自己 import `node:fs`。全文件没有一处 `import { readFile } from "node:fs/promises"`——这条可以通过 grep 验证：

```bash
rg "node:fs" src/tools/fs.ts      # 无输出
```

## 怎么验证

```bash
node --test src/tools/local-fs.test.ts
```

17 条。安全相关的比功能测试更重要：

```ts
test("../ 不能绕过根目录限制", ...)          // 真的写一个外部文件再尝试读
test("符号链接指向外部时被拒绝", ...)
test("超过体积上限时抛错，而不是静默截断", ...)
```

最后那条值得单独说：`FileTooLargeError` 而非静默 `slice`。因为**静默截断会让模型以为读到了完整文件**，然后基于缺失的内容做判断。抛错至少让它知道「这个文件太大，我没读全」，可以换个方式（比如用 grep 定位）。

## 还没解决什么

- **`search` 是朴素递归，没有并发**。大目录会慢。正确做法是限制深度 + 并发遍历，但要先加一个"最多遍历多少文件"的上限。
- **没有缓存**。同一文件在一次对话里被读多次会重复 IO。缓存又会引入「缓存与磁盘不一致」的新问题，暂不做。
- **`list` 不递归**，模型需要自己逐层展开。这是刻意的——递归列一个大目录会把上下文打满。
- **没有写能力**。等有需求时再加，而不是现在就预留接口。
- **`search` 的正则是 JS 正则**，与 `ripgrep` 的语法有差异（不支持 `\K`、变长后行断言等）。模型如果按 rg 语法写会失败。
