module.exports = {
  apps: [
    {
      name: "sports-stream",
      script: "./cluster.js",
      cwd: __dirname,
      exec_mode: "fork",
      instances: 1,
      autorestart: true,
      watch: false,
      wait_ready: true,
      listen_timeout: 20000,
      kill_timeout: 12000,
      max_memory_restart: "2500M",
      merge_logs: true,
      log_date_format: "YYYY-MM-DD HH:mm:ss",
      env: {
        NODE_ENV: "production",
        CLUSTER_WORKERS: "8",
        UV_THREADPOOL_SIZE: "16",
        NODE_OPTIONS: "--max-old-space-size=384",
      },
    },
  ],
};
