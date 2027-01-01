// PM2 process file for self-hosting the Lizard Runner server.
// Start: pm2 start ecosystem.config.cjs && pm2 save && pm2 startup
// After changing this file: pm2 startOrRestart ecosystem.config.cjs --update-env
//
// Memory defaults: Node may use up to 1024 MB of heap and PM2 restarts the
// process if total memory passes 1200 MB. That fits on a 4 GB machine (for
// example an Intel N100) and on a 2 GB cloud instance where the rest of the
// RAM is needed by the OS. On a larger machine you can raise both limits for
// one start, for example:
//   LIZARD_HEAP_MB=1536 LIZARD_RESTART_MB=1800 pm2 start ecosystem.config.cjs
//
// One Node process is enough: the server is event driven and one match tick
// costs well under a millisecond.
const heapMb = Math.max(128, Number(process.env.LIZARD_HEAP_MB) || 1024);
const restartMb = Math.max(256, Number(process.env.LIZARD_RESTART_MB) || 1200);

module.exports = {
  apps: [
    {
      name: 'lizard-runner',
      script: 'server.js',
      cwd: __dirname,
      instances: 1,
      exec_mode: 'fork',
      node_args: `--max-old-space-size=${heapMb}`,
      max_memory_restart: `${restartMb}M`,
      autorestart: true,
      max_restarts: 20,
      min_uptime: '10s',
      restart_delay: 2000,
      kill_timeout: 5000,
      listen_timeout: 8000,
      time: true,
      env: {
        NODE_ENV: 'production',
        PORT: 3001,
      },
    },
  ],
};
