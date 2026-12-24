/*
 * Instant Developer Cloud
 * Copyright Pro Gamma Spa 2000-2021
 * All rights reserved
 */

const fs = require("fs").promises;
const path = require("path");

const Server = require("./server");
const Logger = require("./logger");
const Utils = require("./utils");
const NodeDriver = require("./fs/nodedriver");
const ConfigServer = require("./configserver");
const dbDrivers = require("./db/drivers");


/**
 * @class CloudServer
 * @classdesc
 * Main server class for Instant Developer Cloud Connector.
 * Acts as a reverse proxy that allows databases and file systems to initiate
 * secure connections to cloud applications rather than exposing ports to the internet.
 *
 * Key features:
 * - **Multi-tenant architecture**: Supports multiple databases, file systems, and plugins simultaneously
 * - **WebSocket communication**: Uses Socket.IO for real-time message passing instead of REST APIs
 * - **Dynamic configuration**: Supports hot-reloading of configuration without service restart
 * - **Security**: API key-based authentication for all resources
 * - **Extensibility**: Plugin system for additional functionality (e.g., Active Directory)
 * - **Local configuration**: A page served on the loopback interface writes config.json and reloads it
 *
 * @property {ConfigServer} configServer - Server of the local configuration page
 * @property {Array} servers - List of connected remote servers (IDE/apps)
 * @property {Array} datamodels - List of configured database connections
 * @property {Array} replacedDatamodels - Datamodels the configuration has changed or removed, kept until nobody uses them
 * @property {Array} fileSystems - List of configured file system shares
 * @property {Array} plugins - List of loaded plugins
 * @property {Logger} logger - Logger instance for centralized logging
 * @property {String} id - Unique identifier for this Cloud Connector instance
 * @property {String} name - Name of this Cloud Connector from configuration
 * @property {String} remoteConfigurationKey - Security key for remote configuration changes
 */
class CloudServer
{
  /**
   * Message types used for communication between Cloud Connector and remote servers
   * @enum {String}
   */
  static messageTypes = {
    init: "init",
    response: "response"
  };

  /**
   * Command types supported by the Cloud Connector for remote management
   * @enum {String}
   */
  static commandTypes = {
    restart: "restart",
    changeConfig: "changeConfig",
    changeCode: "changeCode",
    ping: "ping"
  };


  constructor()
  {
    this.servers = [];
    this.datamodels = [];
    this.replacedDatamodels = [];
    this.fileSystems = [];
    this.plugins = [];
    this.logger = new Logger();
    this.id = require("crypto").randomUUID();
  }


  /**
   * Starts the Cloud Connector server.
   * Initializes the configuration, brings up the local configuration page and sets up global
   * error handlers. This is the main entry point for the application.
   */
  async start()
  {
    // Set up first: anything that goes wrong from here on has somewhere to be reported, and a
    // rejection nobody catches ends the process on its own
    process.on("uncaughtException", e => console.error("uncaughtException", e));
    process.on("unhandledRejection", e => console.error("unhandledRejection", e));
    //
    this.log("INFO", `Start Cloud Connector with id=${this.id}`);
    try {
      await this.loadConfig();
    }
    catch (ex) {
      this.log("ERROR", ex.message);
    }
    //
    // Started whether or not the configuration could be loaded: on a fresh install the page is
    // the only way to write one
    this.configServer = new ConfigServer(this);
    await this.configServer.start();
    //
    // Asked to stop, the page is closed before the process goes. Installing a handler takes the
    // default away, so leaving has to be done here: nothing else waits to be tidied up, and a
    // process manager that hears nothing back sends a harder signal on its own.
    for (let signal of ["SIGINT", "SIGTERM"]) {
      process.on(signal, () => {
        this.log("INFO", `Stopping on ${signal}`);
        this.configServer.stop().finally(() => process.exit(0));
      });
    }
  }


  /**
   * Logs a message using the centralized logger.
   * @param {String} level - Log level (ERROR, WARNING, INFO, DEBUG)
   * @param {String} message - Message to log
   * @param {Object} [data] - Additional data to log
   */
  log(level, message, data)
  {
    this.logger.log(level, message, data);
  }


  /**
   * Loads and processes the configuration for the Cloud Connector.
   * Handles environment variable replacement, password encryption/decryption,
   * and initializes all configured resources (datamodels, file systems, plugins, servers).
   * @param {Object} [config] - Configuration object, defaults to reading config.json
   */
  async loadConfig(config)
  {
    config = config || require("./config.json");
    //
    let resolvedConfig = JSON.parse(JSON.stringify(config));
    Utils.replaceEnvVariables(resolvedConfig);
    //
    let key = resolvedConfig.passwordPrivateKey;
    //
    // An unusable key does not stop a connector that today works: it is said out loud, and the
    // passwords are left as the file has them, which is what the drivers have been receiving
    let usableKey = !key || Utils.isValidKey(key);
    if (usableKey) {
      delete this.passwordKeyError;
      Utils.processPasswords(resolvedConfig, key, false, this);
    }
    else {
      // A password that carries an iv was encrypted by a key that worked, and stays encrypted and
      // unreadable; one without it is sitting there in clear. The two are not alternatives: a save
      // from the page makes exactly the configuration where both hold, because the password just
      // retyped loses its iv while the ones left alone keep theirs. Naming the datamodels replaces
      // the line each of them used to get from processPasswords
      let withPassword = resolvedConfig.datamodels?.filter(dm => dm.connectionOptions?.password) || [];
      let locked = withPassword.filter(dm => dm.iv);
      let what = [];
      if (locked.length < withPassword.length || !locked.length)
        what.push("the passwords in config.json are not being encrypted");
      if (locked.length)
        what.push(`the passwords of ${locked.map(dm => `'${dm.name}'`).join(", ")} cannot be decrypted, and those datamodels will not connect`);
      //
      // Kept, and not only logged, because the configuration page saves through this method: whoever
      // has just typed a password has no reason to go and open the log in another tab
      this.passwordKeyError = `${what.join("; ")}: ${Utils.invalidKeyMessage(key)}`;
      this.log("ERROR", this.passwordKeyError);
    }
    //
    this.configChanged = (this.name !== resolvedConfig.name);
    this.name = resolvedConfig.name;
    //
    if (resolvedConfig.remoteConfigurationKey === "00000000-0000-0000-0000-000000000000")
      this.log("WARNING", "The remoteConfigurationKey is set to the default value and will be ignored");
    else {
      if (resolvedConfig.remoteConfigurationKey?.length < 36)
        this.log("WARNING", " The remoteConfigurationKey is shorter than 36 characters. This may weaken security. It is recommended to use a key of at least 36 characters for better robustness.");
      this.remoteConfigurationKey = resolvedConfig.remoteConfigurationKey;
    }
    //
    await this.createDataModels(resolvedConfig);
    await this.createFileSystems(resolvedConfig);
    await this.createPlugins(resolvedConfig);
    await this.createServers(resolvedConfig);
    delete this.configChanged;
    //
    this.log("INFO", "Configuration loaded with success");
    //
    // Resave the config with the passwords encrypted. The write happens in any case, because a
    // configuration arrived from remote is persisted here and nowhere else
    if (usableKey)
      Utils.processPasswords(config, key, true, this);
    await fs.writeFile(path.join(__dirname, "config.json"), JSON.stringify(config, null, 2), {encoding: "utf8"});
  }


  /**
   * Creates and connects all configured remote servers.
   * Handles both application servers and IDE user connections.
   * Disconnects from servers that are no longer in configuration.
   * @param {Object} config - Configuration object containing remoteServers and remoteUserNames
   */
  async createServers(config)
  {
    this.oldServers = this.servers.slice();
    //
    // First attach app servers
    for (let s of config.remoteServers)
      await this.createServer(s, config.connectionOptions);
    //
    // Next, attach "IDE" servers
    for (let uname of config.remoteUserNames) {
      let url;
      //
      // Handled formats: http://domain, http://domain@username, username
      if (uname.startsWith("http://") || uname.startsWith("https://"))
        [url, uname] = uname.split("@");
      //
      await this.createServer(url, config.connectionOptions, uname);
    }
    //
    // Disconnect from the remaining servers
    this.oldServers.forEach(s => s.disconnect());
    delete this.oldServers;
  }


  /**
   * Creates and connects a single server instance.
   * Reuses existing connections when possible, queries console for user location if needed.
   * @param {String} [srvUrl] - Server URL, can be null for username-based lookup
   * @param {Object} [options] - Connection options
   * @param {String} [username] - Username for IDE connections
   */
  async createServer(srvUrl, options, username)
  {
    if (username) {
      if (!srvUrl) {
        // Ask the InDe console where is this user
        try {
          srvUrl = await Utils.serverForUser(username);
          if (!srvUrl)
            return this.log("WARNING", `Can't locate the server for the user ${username}`);
        }
        catch (e) {
          return this.log("ERROR", `Error locating the server for the user ${username}: ${e}`);
        }
      }
      //
      username = username.split("/").pop();
    }
    //
    // socket.io-client under Node builds an invalid URL without a protocol, or with an uppercase one:
    // default to https and lowercase the protocol
    srvUrl = /^(https?|wss?):\/\//i.test(srvUrl) ? srvUrl.replace(/^[a-z]+/i, p => p.toLowerCase()) : `https://${srvUrl}`;
    //
    // Check if server already exists
    for (let i = 0; i < this.oldServers.length; i++) {
      let s = this.oldServers[i];
      if (s.serverUrl === srvUrl && s.ideUserName === username) {
        this.oldServers.splice(i, 1);
        //
        // If config is changed resend init event
        if (this.configChanged)
          this.onServerConnected(s);
        //
        return;
      }
    }
    //
    // Create the server and connect it
    let s = new Server(this, srvUrl, username);
    this.servers.push(s);
    //
    s.connect(options);
  }


  /**
   * Looks for a resource already loaded with the very same configuration, and takes it off the ones to
   * be replaced or removed
   * @param {Array} oldResources - Resources loaded before, changed in place
   * @param {Object} config - Configuration of the resource
   * @param {String} loadedConfig - The same configuration in JSON
   * @returns {Boolean} True if the resource is there and can stay as it is
   */
  keepUnchanged(oldResources, config, loadedConfig)
  {
    let index = oldResources.findIndex(r => r.name === config.name && r.loadedConfig === loadedConfig);
    if (index === -1)
      return false;
    //
    oldResources.splice(index, 1);
    return true;
  }


  /**
   * Creates all configured database connections (datamodels).
   * Initializes new datamodels, replaces the ones whose configuration has changed and removes ones
   * no longer in configuration.
   * @param {Object} config - Configuration object containing datamodels array
   */
  async createDataModels(config)
  {
    this.oldDatamodels = this.datamodels.slice();
    //
    config.datamodels?.forEach(dm => this.createDataModel(dm));
    //
    if (this.oldDatamodels.length)
      this.configChanged = true;
    this.datamodels = this.datamodels.filter(d => !this.oldDatamodels.includes(d));
    this.replacedDatamodels.push(...this.oldDatamodels);
    delete this.oldDatamodels;
    //
    // A changed datamodel lets its connections come to their end, a removed one closes them
    for (let d of this.replacedDatamodels.slice()) {
      if (config.datamodels?.some(dm => dm.name === d.name))
        continue;
      //
      await d.disconnect();
      this.log("INFO", `Datamodel '${d.name}' removed`);
    }
    this.closeReplacedDatamodels();
  }


  /**
   * Closes the pool of the replaced datamodels that nobody uses any more
   */
  closeReplacedDatamodels()
  {
    this.replacedDatamodels = this.replacedDatamodels.filter(d => {
      // A connection being opened is not among the connections yet, and one closed because its server
      // has gone may still be running a statement
      if (d.runningMessages || Object.keys(d.connections).length)
        return true;
      //
      // Not awaited: a database that does not answer would hold back the reload, or the answer to a server
      d.closePool().catch(e => this.log("WARNING", `Error closing the replaced pool of datamodel '${d.name}': ${e.message}`));
      return false;
    });
  }


  /**
   * Creates a single datamodel instance.
   * Loads the appropriate database driver class and initializes the connection.
   * Reuses existing datamodels when configuration hasn't changed, otherwise a new one takes their
   * place: the pool and what the driver has read of the database belong to the old options.
   * @param {Object} config - Datamodel configuration (name, class, APIKey, connectionOptions)
   */
  createDataModel(config)
  {
    // The password is already decrypted, and its iv changes at every save
    delete config.iv;
    //
    // Read before creating the datamodel: the driver adds its own options to the ones of the configuration
    let loadedConfig = JSON.stringify(config);
    if (this.keepUnchanged(this.oldDatamodels, config, loadedConfig))
      return;
    //
    let DriverClass = dbDrivers[config.class];
    if (!DriverClass) {
      this.log("ERROR", `Error creating datamodel ${config.name}: unknown driver class '${config.class}'`,
              {source: "CloudServer.createDataModel"});
      return;
    }
    //
    // Create datamodel from config
    let d = new DriverClass(this, config);
    d.loadedConfig = loadedConfig;
    this.datamodels.push(d);
    this.log("INFO", `Datamodel '${d.name}' initialized`);
    this.configChanged = true;
  }


  /**
   * Creates all configured file system shares.
   * Initializes new file systems, replaces the ones whose configuration has changed and removes ones
   * no longer in configuration.
   * @param {Object} config - Configuration object containing fileSystems array
   */
  async createFileSystems(config)
  {
    this.oldFileSystems = this.fileSystems.slice();
    //
    config.fileSystems?.forEach(fsCfg => this.createFileSystem(fsCfg));
    //
    this.fileSystems = this.fileSystems.filter(f => !this.oldFileSystems.includes(f));
    //
    // Disconnect from the remaining fileSytems
    for (let f of this.oldFileSystems) {
      this.configChanged = true;
      await f.disconnect();
      this.log("INFO", `FileSystem '${f.name}' removed`);
    }
    delete this.oldFileSystems;
  }


  /**
   * Creates a single file system instance.
   * Initializes the NodeDriver for file system operations. When it takes the place of one whose
   * configuration has changed, the files already open stay open, under the new permissions.
   * @param {Object} config - File system configuration (name, path, permissions, APIKey)
   */
  createFileSystem(config)
  {
    let loadedConfig = JSON.stringify(config);
    if (this.keepUnchanged(this.oldFileSystems, config, loadedConfig))
      return;
    //
    try {
      // Create fileSystem from config
      let f = new NodeDriver(this, config);
      f.loadedConfig = loadedConfig;
      //
      let index = this.oldFileSystems.findIndex(old => old.name === f.name);
      if (index !== -1) {
        let [old] = this.oldFileSystems.splice(index, 1);
        this.fileSystems.splice(this.fileSystems.indexOf(old), 1);
        //
        // The same object, not a copy: a file being opened right now will be added to it. The files keep
        // pointing to the old file system, because their handles are on its path; the permissions
        // checked are the ones of the new one, which receives the messages
        f.files = old.files;
      }
      //
      this.fileSystems.push(f);
      this.log("INFO", `FileSystem '${f.name}' initialized`);
      this.configChanged = true;
    }
    catch (e) {
      this.log("ERROR", `Error creating file system ${config.name}: ${e}`,
              {source: "CloudServer.createFileSystem"});
    }
  }


  /**
   * Creates all configured plugins.
   * Initializes new plugins, replaces the ones whose configuration has changed and removes ones
   * no longer in configuration.
   * @param {Object} config - Configuration object containing plugins array
   */
  async createPlugins(config)
  {
    this.oldPlugins = this.plugins.slice();
    //
    config.plugins?.forEach(p => this.createPlugin(p));
    //
    this.plugins = this.plugins.filter(p => !this.oldPlugins.includes(p));
    //
    // Disconnect from the remaining plugins
    for (let p of this.oldPlugins) {
      this.configChanged = true;
      await p.disconnect();
      this.log("INFO", `Plugin '${p.name}' removed`);
    }
    delete this.oldPlugins;
  }


  /**
   * Creates a single plugin instance.
   * Loads the plugin class from the plugins directory by name (lower-cased).
   * @param {Object} config - Plugin configuration (name, class, APIKey)
   */
  createPlugin(config)
  {
    let loadedConfig = JSON.stringify(config);
    if (this.keepUnchanged(this.oldPlugins, config, loadedConfig))
      return;
    //
    let PluginClass;
    try {
      // Plugins are loaded dynamically from ./plugins/<class>/index — the registry
      // is open so users can drop in new plugin folders without editing this file.
      PluginClass = require(`./plugins/${config.class.toLowerCase()}/index`);
    }
    catch (e) {
      this.log("ERROR", `Error creating plugin ${config.name}: ${e}`,
              {source: "CloudServer.createPlugin"});
      return;
    }
    //
    // Create plugin from config
    let p = new PluginClass(this, config);
    p.loadedConfig = loadedConfig;
    this.plugins.push(p);
    this.log("INFO", `Plugin '${p.name}' initialized`);
    this.configChanged = true;
  }


  /**
   * Finds and returns a datamodel by its name.
   * @param {String} name - Name of the datamodel to find
   * @returns {DataModel} The datamodel instance or undefined if not found
   */
  dataModelByName(name)
  {
    return this.datamodels.find(d => d.name === name);
  }


  /**
   * Finds and returns a file system by its name.
   * @param {String} name - Name of the file system to find
   * @returns {NodeDriver} The file system instance or undefined if not found
   */
  getFileSystemByName(name)
  {
    return this.fileSystems.find(f => f.name === name);
  }


  /**
   * Finds and returns a plugin by its name.
   * @param {String} name - Name of the plugin to find
   * @returns {Plugin} The plugin instance or undefined if not found
   */
  getPluginByName(name)
  {
    return this.plugins.find(p => p.name === name);
  }


  /**
   * Event handler called when a remote server establishes connection.
   * Sends initialization message with all available resources (datamodels, file systems, plugins).
   * @param {Server} server - The connected server instance
   */
  onServerConnected(server)
  {
    // Send list of databases supported by this connector
    let msg = {
      type: CloudServer.messageTypes.init,
      data: {
        id: this.id,
        name: this.name,
        version: require("./package.json").version,
        nodeVersion: process.version,
        hostname: require("os").hostname(),
        dmlist: this.datamodels.map(def => {
          return {
            name: def.name,
            class: def.class,
            key: def.APIKey
          };
        }),
        //
        // Send list of file systems supported by this connector
        fslist: this.fileSystems.map(def => {
          return {
            name: def.name,
            path: def.path,
            permissions: def.permissions,
            key: def.APIKey
          };
        }),
        //
        // Send list of plugins supported by this connector
        pluginslist: this.plugins.map(def => {
          return {
            name: def.name,
            class: def.class,
            key: def.APIKey
          };
        })
      }
    };
    //
    server.sendMessage(msg);
  }


  /**
   * Event handler called when a remote server disconnects.
   * Notifies all resources (datamodels, file systems, plugins) about the disconnection.
   * @param {Server} server - The disconnected server instance
   */
  async onServerDisconnected(server)
  {
    // Notify to all datamodels that a server is disconnected
    for (let dm of [...this.datamodels, ...this.replacedDatamodels])
      await dm.onServerDisconnected(server);
    this.closeReplacedDatamodels();
    //
    // Notify to all filesystems that a server is disconnected
    for (let f of this.fileSystems)
      await f.onServerDisconnected(server);
    //
    // Notify to all plugins that a server is disconnected
    for (let p of this.plugins)
      await p.onServerDisconnected(server);
  }


  /**
   * Event handler for incoming messages from remote servers.
   * Routes messages to appropriate resources (datamodels, file systems, plugins) based on message type.
   * @param {Server} server - The server that sent the message
   * @param {Object} data - Message data containing command and parameters
   * @returns {Promise<Object>} Response message with execution result or error
   */
  async onServerMessage(server, data)
  {
    let startTime = new Date();
    //
    // Compose the message of response
    let msg = {
      type: CloudServer.messageTypes.response,
      sid: data.sid,
      dmid: data.dmid,
      appid: data.appid,
      cbid: data.cbid,
      data: {
        name: this.name
      }
    };
    data.server = server;
    let dm;
    try {
      let result;
      if (data.dm) {
        // A connection opened before its datamodel was replaced goes on with that one
        dm = this.replacedDatamodels.find(d => d.name === data.dm && d.connections[data.cid]) || this.dataModelByName(data.dm);
        if (!dm)
          throw new Error(`Datamodel '${data.dm}' not found`);
        //
        // Ask the datamodel
        dm.runningMessages++;
        try {
          result = await dm.onMessage(data);
        }
        finally {
          dm.runningMessages--;
          this.closeReplacedDatamodels();
        }
        if (result?.times)
          result.times.cc = (new Date()).getTime() - startTime.getTime();
      }
      else if (data.fs) {
        msg.fs = true;
        let f = this.getFileSystemByName(data.fs);
        if (!f)
          throw new Error(`File system '${data.fs}' not found`);
        //
        result = await f.onMessage(data);
      }
      else if (data.plugin) {
        msg.plugin = true;
        let plugin = this.getPluginByName(data.plugin);
        if (!plugin)
          throw new Error(`Plugin '${data.plugin}' not found`);
        //
        result = await plugin.onMessage(data);
      }
      else if (data.app) {
        msg.app = true;
        result = await this.onMessage(data);
      }
      else
        throw new Error(`Command '${data.cmd}' unknown`);
      //
      msg.data.result = result;
    }
    catch (e) {
      let stack = e.stack;
      this.log("ERROR", `Error executing '${data.cmd}': ${stack || e.message || e}`);
      msg.data.error = e.message || e.toString();
      //
      // Forward the connector-side stack and driver version so the runtime can
      // diagnose a version/install skew that the bare error message would hide
      msg.data.errorStack = stack;
      if (dm)
        msg.data.driverInfo = dm.getDriverInfo();
    }
    //
    server.sendMessage(msg);
  }


  /**
   * Processes Cloud Connector management commands.
   * Handles restart, configuration changes, code updates, and ping operations.
   * @param {Object} msg - Message containing command type and arguments
   * @throws {Error} If command type is unknown
   */
  async onMessage(msg)
  {
    switch (msg.cmd) {
      case CloudServer.commandTypes.restart:
        await this.restart(msg);
        break;

      case CloudServer.commandTypes.changeConfig:
        await this.changeConfig(msg);
        break;

      case CloudServer.commandTypes.changeCode:
        await this.changeCode(msg);
        break;

      case CloudServer.commandTypes.ping:
        this.ping(msg);
        break;

      default:
        throw new Error(`Command '${msg.type}' unknown`);
    }
  }


  /**
   * Validates the remote configuration key for security-sensitive operations.
   * @param {String} key - The key to validate against remoteConfigurationKey
   * @param {String} operation - Operation name for error message
   * @throws {Error} If key is invalid or remote configuration is not enabled
   */
  checkRemoteConfigurationKey(key, operation)
  {
    if (!this.remoteConfigurationKey)
      throw new Error(`${operation} is not allowed.\nFor allow it you need to set the remoteConfigurationKey in the config.`);
    //
    if (key !== this.remoteConfigurationKey)
      throw new Error("Key for remote configuration is wrong");
  }


  /**
   * Restarts the Cloud Connector service.
   * Validates remote configuration key before executing restart script.
   * @param {Object} [msg] - Message containing restart options and security key
   */
  async restart(msg)
  {
    // Check the key
    if (msg) {
      let options = msg.args[0];
      this.checkRemoteConfigurationKey(options?.key, "Restart");
    }
    //
    // Execute restart
    await Utils.executeScript("restart.bat", this.logger, {detached: true});
    this.logger.log("Restart initiated successfully");
  }


  /**
   * Dynamically updates the Cloud Connector configuration without restart.
   * Validates remote configuration key before applying changes.
   * @param {Object} msg - Message containing new configuration and security key
   */
  async changeConfig(msg)
  {
    // Check the key
    let options = msg.args[1];
    this.checkRemoteConfigurationKey(options?.key, "Change of config");
    //
    let config = msg.args[0];
    if (typeof config === "string")
      config = JSON.parse(config);
    //
    await this.loadConfig(config);
  }


  /**
   * Updates the Cloud Connector source code remotely.
   * Unpacks new code from tar archive, updates node modules, and optionally restarts.
   * Includes security checks to prevent path traversal attacks.
   * @param {Object} msg - Message containing tar archive buffer, options, and security key
   */
  async changeCode(msg)
  {
    // Check the key
    let options = msg.args[1];
    this.checkRemoteConfigurationKey(options?.key, "Change of source code");
    //
    // Validate and sanitize extraction path
    let extractPath = path.resolve(__dirname);
    //
    // Unpack new source code with proper validation
    let tar = require("tar");
    let unpack = tar.extract({
      cwd: extractPath,
      // Additional security options
      strip: 0,
      onentry: entry => {
        // Validate each entry to prevent path traversal
        let entryPath = path.resolve(extractPath, entry.path);
        if (!entryPath.startsWith(extractPath)) {
          entry.abort();
          throw new Error(`Security: Path traversal attempt detected in tar entry: ${entry.path}`);
        }
      }
    });
    //
    await new Promise((resolve, reject) => {
      unpack.on("close", resolve);
      unpack.on("error", reject);
      Utils.bufferToStream(msg.args[0]).pipe(unpack);
    });
    //
    this.logger.log("Source code unpacked successfully");
    //
    // Update node_modules using secure script execution
    await Utils.executeScript("update_node_modules.bat", this.logger);
    this.logger.log("Node modules updated successfully");
    //
    // Restart if required
    if (options.restart)
      await this.restart();
  }


  /**
   * Handles ping command for keep-alive purposes.
   * Does nothing but acknowledge the message.
   * @param {Object} msg - Ping message
   */
  ping(msg)
  {
  }
}


// Start the server
new CloudServer().start();
