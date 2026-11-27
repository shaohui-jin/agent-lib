/*
 * 教程页：目录高亮当前小节。
 *
 * 用 IntersectionObserver 而不是滚动事件监听——
 * 后者在长文档里会频繁触发，且难以判断「当前在哪一节」。
 */

const tocLinks = Array.from(document.querySelectorAll(".docs-toc a"));
const headings = tocLinks
  .map((a) => {
    const id = a.getAttribute("href")?.slice(1);
    const el = id ? document.getElementById(id) : null;
    return el ? { link: a, el } : null;
  })
  .filter(Boolean);

if (headings.length > 0) {
  const observer = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        const hit = headings.find((h) => h.el === entry.target);
        if (!hit) continue;
        for (const h of headings) h.link.style.color = "";
        hit.link.style.color = "var(--fg)";
      }
    },
    {
      // 顶部留出顶栏高度，避免刚进视口就切
      rootMargin: "-76px 0px -70% 0px",
    },
  );

  for (const h of headings) observer.observe(h.el);
}
