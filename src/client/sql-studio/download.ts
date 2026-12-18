/**
 * 浏览器端文本文件下载（Blob + <a download>），不触碰服务端文件系统。
 * Browser-side text download (Blob + <a download>); never writes to the server filesystem.
 */
export function triggerDownload(filename: string, text: string, mime: string): void {
  try {
    const blob = new Blob([text], { type: mime })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = filename
    a.style.display = 'none'
    document.body.appendChild(a)
    a.click()
    a.remove()
    setTimeout(() => {
      try {
        URL.revokeObjectURL(url)
      } catch {
        /* ignore */
      }
    }, 2000)
  } catch {
    // 无 DOM 或被阻止：静默忽略
  }
}
