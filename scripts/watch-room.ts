export {};
// Open the HUMAN's public waiting room before launching either player.
// Never accepts a private capability URL or sends join/play requests.
const args = Bun.argv.slice(2), printOnly = args.includes('--print');
const input = args.filter(arg => arg !== '--print');
try {
  if (input.length !== 1) throw new Error('用法：bun run watch:room https://你的域名/r/房码 [--print]');
  const url = new URL(input[0]!);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || !/^\/r\/[A-Za-z0-9_-]{1,12}$/.test(url.pathname)) {
    throw new Error('仅接受公开好友房 HTTP(S) 链接 /r/房码；不能使用私密参赛链接。');
  }
  url.search = '?watch=1'; url.hash = '';
  const target = url.toString();
  if (!printOnly) {
    const command = process.platform === 'darwin' ? ['open', target]
      : process.platform === 'win32' ? ['rundll32.exe', 'url.dll,FileProtocolHandler', target]
      : ['xdg-open', target];
    const child = Bun.spawn(command, { stdout: 'ignore', stderr: 'inherit' });
    if (await child.exited !== 0) throw new Error('浏览器未能打开。请手动打开下面的公开链接：\n' + target);
  }
  console.log(target);
  if (!printOnly) console.log('已请求打开系统浏览器。请确认观战席已显示，再让 Agent 入座；此命令不会开始比赛。');
} catch (error) {
  console.error(error instanceof Error ? error.message : '无法打开观战席'); process.exitCode = 1;
}
