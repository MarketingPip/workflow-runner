import ini from "https://esm.sh/ini";

const inis = `
[Unit]
Description=My Workflow Runner (user service)

[Service]
Type=simple
WorkingDirectory=/home/youruser/myapp
ExecStart=/usr/bin/python3 /home/youruser/myapp/main.py
Restart=always
RestartSec=5

[Install]
WantedBy=default.target`;

const config = ini.parse(inis);

class ServiceRunner {
constructor(config) {
  this.config = config.Service;
  this.metadata = config.Unit;
  this.pid = null;
  this.status = "stopped";

  this.restartCount = 0;
  this.maxRestarts = 3;
}

  log(msg, color = "white") {
    console.log(`%c[systemd-mock] %c${msg}`, "color: #555; font-weight: bold", `color: ${color}`);
  }

  async start() {
    this.log(`Starting ${this.metadata.Description}...`, "cyan");
    this.status = "starting";

    // Simulate Directory Check
    this.log(`Navigating to ${this.config.WorkingDirectory}`, "gray");
    
    // Simulate Process Launch
    await new Promise(r => setTimeout(r, 1000));
    this.pid = Math.floor(Math.random() * 9000) + 1000;
    this.status = "running";
    
    this.log(`Active: running (plugin) since ${new Date().toLocaleTimeString()}`, "green");
    this.log(`Main PID: ${this.pid} (python3)`, "yellow");

    // Randomly "crash" to demonstrate the RestartSec logic from the INI
    setTimeout(() => this.crash(), 4000);
  }

 crash() {
  this.log(`Process ${this.pid} died unexpectedly!`, "red");
  this.status = "failed";
  this.pid = null;

  const restart = (this.config.Restart || "no").toLowerCase();

  if (restart === "always" && this.restartCount < this.maxRestarts) {
    this.restartCount++;

    const delay = parseInt(this.config.RestartSec || "0", 10);

    this.log(
      `Restarting in ${delay}s (attempt ${this.restartCount}/${this.maxRestarts})`,
      "orange"
    );

    setTimeout(() => this.start(), delay * 1000);
  } else {
    this.log(`Service stopped permanently after crash.`, "gray");
    this.status = "stopped";
  }
}
}

// Initialize and execute the shell
const runner = new ServiceRunner(config);
runner.start();


// implement 2 
 
// The "File System" mock
const serviceFile = `
[Unit]
Description=Startup Program Runner

[Service]
Type=simple
WorkingDirectory=/home/user/startup
ExecStart=/usr/bin/node server.js
Restart=always
RestartSec=5

[Install]
WantedBy=default.target
`;

// --- MVP Shell Logic ---

const startupManager = {
  config: {},
  
  load(raw) {
    this.config = ini.parse(raw);
    console.log(`%c[System] Loaded: ${this.config.Unit.Description}`, "color: cyan; font-weight: bold;");
  },

  run() {
    const { ExecStart, WorkingDirectory } = this.config.Service;
    
    console.log(`%c[Process] Changing directory to: ${WorkingDirectory}`, "color: gray;");
    console.log(`%c[Process] Executing: ${ExecStart}...`, "color: green; font-weight: bold;");
    
    // Simulate a successful "boot"
    this.status();
  },

  status() {
    console.table(this.config.Service);
  }
};

// --- Execution ---
//startupManager.load(serviceFile);
//startupManager.run();
