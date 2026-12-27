import { resolve } from 'node:path';

function xml(text: string) {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}
function unitString(value: string) {
  return JSON.stringify(value.replaceAll('%', '%%'));
}
export function serviceTemplate(file: string, format: 'systemd' | 'launchd') {
  const script = resolve(process.argv[1]!);
  const args = [
    process.execPath,
    ...(script.endsWith('.ts') ? ['--import', import.meta.resolve('tsx')] : []),
    script,
    '-c',
    resolve(file),
    'serve',
    '--drain-timeout',
    '15',
  ];
  const path = process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin';
  if ([...args, path].some((arg) => /[\x00-\x1f]/.test(arg)))
    throw Error('服务路径不能包含控制字符');
  if (format === 'systemd')
    return `[Unit]
Description=tab-ai
After=network.target

[Service]
Type=simple
Environment=${unitString('PATH=' + path)}
ExecStart=${args.map((arg) => unitString(arg.replaceAll('$', '$$$$'))).join(' ')}
Restart=on-failure
RestartSec=5
TimeoutStopSec=30

[Install]
WantedBy=default.target`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>com.tab-ai.serve</string>
  <key>ProgramArguments</key>
  <array>
${args.map((arg) => '    <string>' + xml(arg) + '</string>').join('\n')}
  </array>
  <key>EnvironmentVariables</key>
  <dict><key>PATH</key><string>${xml(path)}</string></dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>ExitTimeOut</key><integer>30</integer>
</dict>
</plist>`;
}
