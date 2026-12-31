// PM2 process file for self-hosting the Lizard Runner server.
// Start: pm2 start ecosystem.config.cjs && pm2 save && pm2 startup
//
// The heap cap and restart limit keep the server friendly to a small machine
// such as an Intel N100 with 4 GB RAM. One Node process is enough: the server
// is event driven and one match tick costs well under a millisecond.
module.exports = {
  apps: [
    {
      name: 'lizard-runner',
      script: 'server.js',
      cwd: __dirname,
      instances: 1,
      exec_mode: 'fork',
      node_args: '--max-old-space-size=256',
      max_memory_restart: '300M',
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
