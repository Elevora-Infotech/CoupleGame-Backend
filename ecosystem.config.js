'use strict';
module.exports = {
  apps: [
    {
      name: 'couplegame-backend',
      script: 'server.js',
      cwd: '/home/ubuntu/CoupleGame-Backend',
      instances: 1,
      exec_mode: 'fork',
      autorestart: true,
      env: {
        NODE_ENV: 'production',
        // bcrypt password hashes/compares run on the libuv threadpool.
        // Default pool is 4; 8 lets auth crypto use spare capacity on
        // larger instances without starving the event loop.
        UV_THREADPOOL_SIZE: '8',
      },
    },
  ],
};
