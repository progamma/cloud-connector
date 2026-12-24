/*
 * Instant Developer Cloud
 * Copyright Pro Gamma Spa 2000-2021
 * All rights reserved
 */

/**
 * @class DataModel
 * @classdesc
 * Base class for all database connectors in the Cloud Connector.
 * Provides a unified interface for database operations across different database systems
 * (PostgreSQL, MySQL, MS SQL Server, Oracle, ODBC).
 * Manages connection pooling, transactions, and metadata operations.
 *
 * Key features:
 * - **Connection pooling**: Efficient connection management with configurable pool limits
 * - **Transaction support**: Full ACID transaction support with begin/commit/rollback
 * - **Metadata operations**: Schema introspection for tables, columns, keys, and relationships
 * - **Parameter binding**: Safe parameter binding with SQL injection prevention
 * - **Multi-database support**: Unified API across different database systems
 * - **API key security**: All operations require valid API key authentication
 *
 * @property {CloudServer} parent - Parent CloudServer instance
 * @property {Object} connections - Active connections mapped by connection ID
 * @property {Object} pool - Database connection pool
 * @property {String} name - Name of this datamodel instance
 * @property {String} class - Database driver class name
 * @property {String} APIKey - API key for authentication
 * @property {Object} connectionOptions - Database connection parameters, with the ones the driver adds
 * @property {String} configuredOptions - Connection parameters as the configuration has them, in JSON
 * @property {String} moduleName - Node module name for the database driver
 *
 * @param {CloudServer} parent - Parent CloudServer instance
 * @param {Object} config - Datamodel configuration
 * @param {String} config.name - Name of the datamodel
 * @param {String} config.class - Database driver class
 * @param {String} config.APIKey - API key for authentication
 * @param {Object} config.connectionOptions - Connection parameters
 */
class DataModel
{
  /**
   * Command types supported by the DataModel for database operations
   * @enum {String}
   */
  static commandTypes = {
    open: "open",
    close: "close",
    execute: "execute",
    begin: "begin",
    commit: "commit",
    rollback: "rollback",
    listTables: "listTables",
    listTablePrimaryKeys: "listTablePrimaryKeys",
    listTableColumns: "listTableColumns",
    listTableForeignKeys: "listTableForeignKeys",
    ping: "ping",
    cancel: "cancel"
  };

  /**
   * Describes the entries this driver accepts inside connectionOptions, so that the local
   * configuration page can offer a form with only the options this driver understands.
   * A name is a path, so "pool.max" is the max entry of the nested pool object. An entry with no
   * default of its own carries a placeholder instead, so that an empty field still shows its shape.
   *
   * means names what an entry is, the same for every driver, where the drivers call it differently:
   * the page carries a value from one entry to another with the same meaning when the driver of a
   * datamodel is changed, so that the host is not lost because another driver calls it server.
   * Only entries that take the very same value have it: a timeout in seconds does not mean what
   * one in milliseconds does. Where either of two entries has one it decides, and the same name is
   * not enough: the connectionTimeout of ODBC and that of SQL Server are not the same thing.
   * @type {Array<{name: String, means: String, label: String, type: String, required: Boolean,
   *               default: *, placeholder: String, help: String}>}
   */
  static connectionOptionsSchema = [];

  /**
   * Describes the entries this driver accepts beside name, class and APIKey, outside of
   * connectionOptions. Same shape as connectionOptionsSchema.
   * @type {Array<Object>}
   */
  static datamodelOptionsSchema = [];


  constructor(parent, config)
  {
    this.parent = parent;
    this.connections = {};
    //
    for (let k in config)
      this[k] = config[k];
    //
    this.updateConnectionOptions(this.connectionOptions);
    //
    if (this.APIKey === "00000000-0000-0000-0000-000000000000") {
      this.parent.log("WARNING", `The APIKey of dataModel '${this.name}' is set to the default value and will be ignored`);
      this.APIKey = "";
    }
    else if (this.APIKey?.length < 36)
      this.parent.log("WARNING", `The APIKey of dataModel '${this.name}' is shorter than 36 characters. This may weaken security. It is recommended to use a key of at least 36 characters for better robustness.`);
  }


  /**
   * Adds to the connection options of the configuration the ones the driver needs for itself.
   * @private
   * @param {Object} options - Connection options, changed in place
   */
  _addDriverOptions(options)
  {
  }


  /**
   * Takes the connection options from the configuration, when it is loaded and when it is reloaded
   * @param {Object} options - Connection options as the configuration has them, changed in place
   * @returns {Boolean} True if the configuration has changed them
   */
  updateConnectionOptions(options)
  {
    // Compared as the configuration has them: the driver adds its own to the ones in use, and so does
    // its module when it opens the pool (mssql)
    let configuredOptions = JSON.stringify(options);
    if (this.configuredOptions === configuredOptions)
      return false;
    //
    this.configuredOptions = configuredOptions;
    this._addDriverOptions(options);
    this.connectionOptions = options;
    return true;
  }


  /**
   * Routes incoming messages to appropriate command handlers.
   * Central message dispatcher for all database operations.
   * @param {Object} msg - Message object containing command and parameters
   * @param {String} msg.cmd - Command type from DataModel.commandTypes
   * @param {Object} msg.args - Command arguments
   * @returns {Promise<Object>} Command execution result
   * @throws {Error} If command is not supported
   */
  async onMessage(msg)
  {
    switch (msg.cmd) {
      case DataModel.commandTypes.open:
        return await this.openConnection(msg);

      case DataModel.commandTypes.close:
        await this.closeConnection(msg);
        break;

      case DataModel.commandTypes.execute:
        return await this.execute(msg);

      case DataModel.commandTypes.begin:
        await this.beginTransaction(msg);
        break;

      case DataModel.commandTypes.commit:
        await this.commitTransaction(msg);
        break;

      case DataModel.commandTypes.rollback:
        await this.rollbackTransaction(msg);
        break;

      case DataModel.commandTypes.listTables:
        return await this.listTables(msg);

      case DataModel.commandTypes.listTablePrimaryKeys:
        return await this.listTablePrimaryKeys(msg);

      case DataModel.commandTypes.listTableColumns:
        return await this.listTableColumns(msg);

      case DataModel.commandTypes.listTableForeignKeys:
        return await this.listTableForeignKeys(msg);

      case DataModel.commandTypes.ping:
        this.ping(msg);
        break;

      case DataModel.commandTypes.cancel:
        await this.cancel(msg);
        break;

      default:
        throw new Error(`Command '${msg.cmd}' not supported`);
    }
  }


  /**
   * Loads the database driver module if not already loaded.
   * Uses global cache to avoid reloading modules.
   * @returns {Boolean} True if module loaded successfully, false otherwise
   */
  loadModule()
  {
    try {
      if (!global[this.moduleName])
        global[this.moduleName] = require(this.moduleName);
      return true;
    }
    catch {
      return false;
    }
  }


  /**
   * Returns a human-readable descriptor of the loaded driver module and its
   * version, reported alongside errors so the runtime can spot a version/install skew.
   * @returns {String} Driver descriptor, e.g. "mssql@12.2.1"
   */
  getDriverInfo()
  {
    let version;
    try {
      version = require(`${this.moduleName}/package.json`).version;
    }
    catch {
      version = "unknown";
    }
    //
    return `${this.moduleName}@${version}`;
  }


  /**
   * Initializes the database connection pool if not already created.
   * Delegates to driver-specific _initPool implementation.
   */
  async getPool()
  {
    if (this.pool)
      return;
    //
    this.pool = await this._initPool();
  }


  /**
   * Closes the connection pool and releases all resources.
   * Delegates to driver-specific _closePool implementation.
   */
  async closePool()
  {
    if (!this.pool)
      return;
    //
    try {
      // Call driver-specific pool closure
      await this._closePool();
    }
    finally {
      delete this.pool;
    }
  }


  /**
   * Opens a connection and closes it again, to verify that the configured options really reach
   * the database. It goes through the same path a remote server would, so what it proves is what
   * the connector will do; the pool it opens is closed, so nothing survives the check.
   * @returns {Promise<String>} Descriptor of the driver that answered, e.g. "mysql2@3.24.3"
   * @throws {Error} Whatever the driver raises when the connection cannot be opened
   */
  async testConnection()
  {
    let cid = require("crypto").randomUUID();
    try {
      await this.openConnection({cid});
      await this.closeConnection({cid});
      return this.getDriverInfo();
    }
    finally {
      try {
        await this.closePool();
      }
      catch (e) {
        // Reported rather than thrown: a failure here would hide the error the caller is testing for
        this.parent.log("WARNING", `Unable to close the test pool of datamodel '${this.name}': ${e.message}`);
      }
    }
  }


  /**
   * Binds parameters to a SQL statement by replacing parameter placeholders with actual values.
   * Handles proper escaping and type conversion based on parameter data types.
   * @param {String} sql - SQL statement with parameter placeholders
   * @param {Array} params - Array of parameter values or parameter objects with dataType
   * @returns {String} SQL statement with parameters bound
   */
  bindParameters(sql, params)
  {
    if (!params)
      return sql;
    //
    let parIndex = 0;
    let i = 0;
    let result = "";
    while (i < sql.length) {
      // Check for single-line comment
      if (sql.slice(i, i + 2) === "--") {
        // Find end of line considering different line endings
        let endComment = sql.length;
        for (let j = i; j < sql.length; j++) {
          if (sql.charAt(j) === "\n" || sql.charAt(j) === "\r") {
            endComment = j;
            break;
          }
        }
        result += sql.slice(i, endComment);
        i = endComment;
        continue;
      }
      //
      // Check for multi-line comment
      if (sql.slice(i, i + 2) === "/*") {
        let endComment = sql.indexOf("*/", i + 2);
        if (endComment === -1) endComment = sql.length;
        else endComment += 2;
        result += sql.slice(i, endComment);
        i = endComment;
        continue;
      }
      //
      // Check for dollar-quoted string (PostgreSQL)
      if (sql.charAt(i) === "$") {
        let match = sql.slice(i).match(/^\$([^$]*)\$/);
        if (match) {
          let tag = match[0];
          let endTag = sql.indexOf(tag, i + tag.length);
          if (endTag !== -1) {
            endTag += tag.length;
            result += sql.slice(i, endTag);
            i = endTag;
            continue;
          }
        }
      }
      //
      // Check for standard quoted string
      if (sql.charAt(i) === "'") {
        result += "'";
        i++;
        // Process string content with proper escape handling
        while (i < sql.length) {
          if (sql.charAt(i) === "'") {
            // Check for escaped quote (two consecutive quotes)
            if (i + 1 < sql.length && sql.charAt(i + 1) === "'") {
              result += "''";
              i += 2;
            }
            else {
              // End of string
              result += "'";
              i++;
              break;
            }
          }
          else {
            result += sql.charAt(i);
            i++;
          }
        }
        continue;
      }
      //
      // Check for parameter placeholder
      let parName = this.getParameterName(parIndex);
      if (sql.slice(i, i + parName.length) === parName) {
        // Check if this is actually a parameter (not part of a word)
        let beforeOk = i === 0 || /[^a-zA-Z0-9_]/.test(sql.charAt(i - 1));
        let afterOk = i + parName.length >= sql.length || /[^a-zA-Z0-9_]/.test(sql.charAt(i + parName.length));
        if (beforeOk && afterOk) {
          let par = params[parIndex];
          //
          // Handle different parameter types
          if (par?.dataType) {
            // Use existing toSql method for typed parameters
            par = this.toSql(par.value, par.dataType, par.maxLen, par.scale);
          }
          else if (par === null || par === undefined) {
            // Handle null/undefined values
            par = "NULL";
          }
          else if (typeof par === "string") {
          // Use improved quoteString for string values
            par = DataModel.quoteString(par);
          }
          else if (typeof par === "number") {
            // Validate numeric values to prevent injection
            if (!isFinite(par))
              throw new Error(`Invalid numeric parameter at index ${parIndex}: ${par}`);
            par = String(par);
          }
          else if (typeof par === "boolean") {
            // Convert boolean to SQL boolean representation
            par = par ? "1" : "0";
          }
          else if (par instanceof Date) {
            // Convert Date to ISO string format
            par = DataModel.quoteString(par.toISOString());
          }
          else {
            // For other types, convert to string and escape
            par = DataModel.quoteString(String(par));
          }
          //
          result += par;
          i += parName.length;
          parIndex++;
          continue;
        }
      }
      //
      // Regular character
      result += sql.charAt(i);
      i++;
    }
    //
    return result;
  }


  /**
   * Returns the placeholder name for a query parameter at given index.
   * Default implementation returns "?" for positional parameters.
   * Override in subclasses for different parameter styles.
   * @param {Number} index - Zero-based parameter index
   * @returns {String} Parameter placeholder (e.g., "?", "$1", ":p1")
   */
  getParameterName(index)
  {
    return "?";
  }


  /**
   * Escapes and quotes a string value for safe use in SQL statements.
   * Doubles single quotes and wraps the string in single quotes.
   * Also handles null bytes and other potentially dangerous characters.
   * @param {String} s - String value to escape and quote
   * @returns {String} SQL-safe quoted string literal
   */
  static quoteString(s)
  {
    // Handle null/undefined
    if (s === null || s === undefined)
      return "NULL";
    //
    // Ensure it's a string
    s = String(s);
    //
    // Remove null bytes which can truncate SQL strings
    s = s.replace(/[\0]/g, "");
    //
    // Replace all single quotes with doubled single quotes (standard SQL escaping)
    s = s.replace(/'/g, "''");
    //
    return `'${s}'`;
  }


  /**
   * Opens a new connection to the database and registers it with the connection pool.
   * @param {Object} msg - Message object containing connection parameters
   * @param {String} msg.cid - Connection ID for tracking this connection
   * @param {Server} msg.server - Server instance associated with this connection
   * @returns {Promise<Object|undefined>} What the cloud application needs to know about the session, if anything
   * @throws {Error} Throws error if driver module not found or connection fails
   */
  async openConnection(msg)
  {
    // Load module
    if (!this.loadModule())
      throw new Error(`${this.class} driver not found.\nInstall "${this.moduleName}" module and try again`);
    //
    await this.getPool();
    //
    let conn = await this._openConnection();
    this.connections[msg.cid] = conn;
    conn.server = msg.server;
    return this._describeSession(conn);
  }


  /**
   * Describes the session of a connection just opened to the cloud application, for a driver whose way
   * of writing a command depends on it
   * @private
   * @param {Object} conn - Connection just opened
   * @returns {Object|undefined} Session information, nothing by default
   */
  _describeSession(conn)
  {
  }


  /**
   * Closes an active database connection, giving it back to the connection pool unless it is to be discarded.
   * @param {Object} msg - Message object containing disconnection parameters
   * @param {String} msg.cid - Connection ID identifying the connection to close
   * @param {Boolean} [msg.discard] - True when the pool must not reuse the connection, whatever state it is in
   * @throws {Error} Throws error if connection closing fails
   */
  async closeConnection(msg)
  {
    let conn = this.connections[msg.cid];
    if (!conn)
      return;
    //
    try {
      if (msg.discard)
        await this._discardConnection(conn);
      else
        await this._closeConnection(conn);
    }
    finally {
      delete this.connections[msg.cid];
    }
  }


  /**
   * Closes a connection so that the pool does not reuse it: the database rolls back its transaction.
   * Drivers whose pool would take it back as it is override this method.
   * @private
   * @param {Object} conn - Connection to discard
   */
  async _discardConnection(conn)
  {
    await this._closeConnection(conn);
  }


  /**
   * Execute a SQL command on the database with optional parameters
   * @param {Object} msg - Message object containing execution parameters
   * @param {String} msg.cid - Connection ID identifying the database connection
   * @param {String} msg.sql - SQL statement to execute
   * @param {Array} [msg.pars] - Array of parameters for parameterized queries (optional)
   * @param {Object} [msg.options] - Additional execution options (optional)
   * @throws {Error} Throws error if connection is closed or execution fails
   * @returns {Promise<Object>} Promise resolving to result set with rows, affected count, and timing info
   */
  async execute(msg)
  {
    let conn = this.connections[msg.cid];
    if (!conn)
      throw new Error("Connection closed");
    //
    // Deserialize some parameters
    msg.pars?.forEach((p, i) => {
      if (p && typeof p === "object" && p.type === "buffer" && p.data)
        msg.pars[i] = Buffer.from(p.data, "base64");
    });
    //
    let startTime = new Date();
    let rs;
    conn.executing = this._execute(conn, msg);
    try {
      rs = await conn.executing;
    }
    finally {
      delete conn.executing;
    }
    rs.times = {qry: (new Date()).getTime() - startTime.getTime()};
    return rs;
  }


  /**
   * Stops on the database the statement running on a connection. The cloud application sends the
   * next command of the connection only after the answer: the answer comes once the request has
   * reached the database, so that it cannot stop that command in place of this one
   * @param {Object} msg - Message object
   * @param {String} msg.cid - Connection ID identifying the database connection
   * @throws {Error} Throws error if the database cannot be asked to stop the statement
   */
  async cancel(msg)
  {
    // The statement has already ended, or the connection has been closed: nothing to stop
    let conn = this.connections[msg.cid];
    if (!conn?.executing)
      return;
    //
    await this._cancel(conn);
  }


  /**
   * Asks the database to stop the statement running on a connection. A statement stopped fails with
   * the error of the database
   * @private
   * @param {Object} conn - Connection running the statement
   */
  async _cancel(conn)
  {
    throw new Error(`${this.class} cannot stop a running statement`);
  }


  /**
   * Converts database native values to JavaScript values.
   * Handles datetime conversions with timezone support via moment.js.
   * @param {*} v - Native database value to convert
   * @param {Object} options - Conversion options with srcDT, dstDT, moment, withoutTimeZone
   * @returns {*} JavaScript value converted according to target data type
   */
  convertValue(value)
  {
    if (value instanceof Buffer)
      return {
        type: "buffer",
        data: value.toString("base64")
      };
    return value;
  }


  /**
   * Begins a database transaction on the specified connection.
   * @param {Object} msg - Message object containing transaction parameters
   * @param {String} msg.cid - Connection ID identifying the database connection
   * @throws {Error} Throws error if connection is closed or transaction fails
   */
  async beginTransaction(msg)
  {
    let conn = this.connections[msg.cid];
    if (!conn)
      throw new Error("Connection closed");
    //
    conn.transaction = await this._beginTransaction(conn) || true;
  }


  /**
   * Commits the current database transaction on the specified connection.
   * @param {Object} msg - Message object containing transaction parameters
   * @param {String} msg.cid - Connection ID identifying the database connection
   * @throws {Error} Throws error if connection is closed or commit fails
   */
  async commitTransaction(msg)
  {
    let conn = this.connections[msg.cid];
    if (!conn)
      throw new Error("Connection closed");
    //
    try {
      await this._commitTransaction(conn);
    }
    finally {
      delete conn.transaction;
    }
  }


  /**
   * Rolls back the current database transaction on the specified connection.
   * @param {Object} msg - Message object containing transaction parameters
   * @param {String} msg.cid - Connection ID identifying the database connection
   * @throws {Error} Throws error if connection is closed or rollback fails
   */
  async rollbackTransaction(msg)
  {
    let conn = this.connections[msg.cid];
    if (!conn)
      throw new Error("Connection closed");
    //
    try {
      await this._rollbackTransaction(conn);
    }
    finally {
      delete conn.transaction;
    }
  }


  /**
   * Retrieve list of all tables in the database
   * @param {Object} msg - Message object containing request parameters
   * @param {String} msg.cid - Connection ID identifying the database connection
   * @param {Object} msg.options - Query options for filtering tables
   * @param {String} [msg.options.schema] - Schema name to filter tables (optional)
   * @param {String} [msg.options.pattern] - Pattern for table name matching (optional)
   * @throws {Error} Throws error if connection is closed or query fails
   * @returns {Promise<Array>} Promise resolving to array of table objects with metadata
   */
  async listTables(msg)
  {
    let conn = this.connections[msg.cid];
    if (!conn)
      throw new Error("Connection closed");
    //
    return await this._listTables(conn, msg.options);
  }


  /**
   * Retrieve list of primary key columns for a specific table
   * @param {Object} msg - Message object containing request parameters
   * @param {String} msg.cid - Connection ID identifying the database connection
   * @param {Object} msg.options - Query options containing table information
   * @param {String} msg.options.table - Table name to get primary keys for
   * @param {String} [msg.options.schema] - Schema name containing the table (optional)
   * @throws {Error} Throws error if connection is closed or query fails
   * @returns {Promise<Array>} Promise resolving to array of primary key column definitions
   */
  async listTablePrimaryKeys(msg)
  {
    let conn = this.connections[msg.cid];
    if (!conn)
      throw new Error("Connection closed");
    //
    return await this._listTablePrimaryKeys(conn, msg.options);
  }


  /**
   * Retrieve detailed column information for a specific table
   * @param {Object} msg - Message object containing request parameters
   * @param {string} msg.cid - Connection ID identifying the database connection
   * @param {Object} msg.options - Query options containing table information
   * @param {string} msg.options.table - Table name to get column information for
   * @param {string} [msg.options.schema] - Schema name containing the table (optional)
   * @throws {Error} Throws error if connection is closed or query fails
   * @returns {Promise<Array>} Promise resolving to array of column objects with name, type, nullable, default, etc.
   */
  async listTableColumns(msg)
  {
    let conn = this.connections[msg.cid];
    if (!conn)
      throw new Error("Connection closed");
    //
    return await this._listTableColumns(conn, msg.options);
  }


  /**
   * Retrieve list of foreign key constraints for a specific table
   * @param {Object} msg - Message object containing request parameters
   * @param {String} msg.cid - Connection ID identifying the database connection
   * @param {Object} msg.options - Query options containing table information
   * @param {String} msg.options.table - Table name to get foreign key constraints for
   * @param {String} [msg.options.schema] - Schema name containing the table (optional)
   * @throws {Error} Throws error if connection is closed or query fails
   * @returns {Promise<Array>} Promise resolving to array of foreign key constraint definitions with source/target info
   */
  async listTableForeignKeys(msg)
  {
    let conn = this.connections[msg.cid];
    if (!conn)
      throw new Error("Connection closed");
    //
    return await this._listTableForeignKeys(conn, msg.options);
  }


  /**
   * Health check endpoint for verifying connection status
   * @param {Object} msg - Message object for ping request
   * @param {String} msg.cid - Connection ID to verify (optional)
   */
  ping(msg)
  {
  }


  /**
   * Event handler called when a server connection is lost.
   * Automatically closes all database connections associated with the disconnected server.
   * @param {Server} server - Server instance that has disconnected
   */
  async onServerDisconnected(server)
  {
    // Close all pending connections to that server
    await this.disconnect(server);
  }


  /**
   * Closes all database connections, optionally filtering by server.
   * @param {Server} [server] - Optional server instance to filter connections (if provided, only closes connections to this server)
   * @throws {Error} Throws error with connection details if closing fails
   */
  async disconnect(server)
  {
    // Close all pending connections
    for (let cid in this.connections) {
      if (server && this.connections[cid].server !== server)
        continue;
      //
      try {
        await this.closeConnection({cid});
      }
      catch (e) {
        throw new Error(`Error closing connection of datamodel ${this.name}': ${e}`);
      }
    }
    //
    // If no server specified (closing all connections), also close the pool
    if (!server) {
      try {
        await this.closePool();
      }
      catch (e) {
        // Log error but don't throw to ensure cleanup continues
        this.parent?.log("ERROR", `Error closing pool for datamodel '${this.name}': ${e}`);
      }
    }
  }
}


// Export module for node
module.exports = DataModel;
