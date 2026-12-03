export interface PiRunAs {
  uid: number;
  gid: number;
}

export function piLaunchCommand(command: string, runAs?: PiRunAs): [string, ...string[]] {
  if (!runAs) return [command];
  if (process.platform !== 'linux') throw new Error('agents.pi.runAs 需要 Linux setpriv。');
  return [
    '/usr/bin/setpriv',
    `--reuid=${runAs.uid}`,
    `--regid=${runAs.gid}`,
    '--clear-groups',
    '--bounding-set=-all',
    '--inh-caps=-all',
    '--ambient-caps=-all',
    '--no-new-privs',
    '--reset-env',
    '--',
    command,
  ];
}
