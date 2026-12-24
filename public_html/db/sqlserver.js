/*
 * Instant Developer Cloud
 * Copyright Pro Gamma Spa 2000-2021
 * All rights reserved
 */
/* global mssql */

const DataModel = require("./datamodel");


/**
 * @class SQLServer
 * @classdesc
 * SQL Server database connector implementation for the Cloud Connector.
 * Provides Microsoft SQL Server-specific database operations including connection pooling,
 * transaction handling, and advanced SQL Server features. Uses the mssql driver
 * for reliable SQL Server connectivity.
 *
 * Key features:
 * - **Connection pooling**: Efficient SQL Server connection management
 * - **Transaction support**: Full ACID transactions with explicit control
 * - **Date handling**: Local timezone support with multiple date/time types
 * - **Named parameters**: SQL Server-style @P1, @P2 parameter binding
 * - **Identity support**: Automatic SCOPE_IDENTITY() retrieval for inserts
 * - **Multiple result sets**: Support for batch operations
 *
 * @extends DataModel
 * @param {CloudServer} parent - Parent CloudServer instance
 * @param {Object} config - SQL Server configuration
 * @param {String} config.name - Name of this datamodel instance
 * @param {String} config.APIKey - API key for authentication
 * @param {Object} config.connectionOptions - SQL Server connection parameters
 * @param {String} config.connectionOptions.server - Database server hostname
 * @param {Number} [config.connectionOptions.port] - Database port (default 1433)
 * @param {String} config.connectionOptions.database - Database name
 * @param {String} config.connectionOptions.user - Database user
 * @param {String} config.connectionOptions.password - Database password
 */
class SQLServer extends DataModel
{
  /** @inheritdoc */
  static connectionOptionsSchema = [
    {
      name: "server",
      means: "server",
      group: "server",
      label: "Server",
      type: "string",
      required: true,
      default: "localhost",
      help: "Hostname, optionally followed by \\instance"
    },
    {
      name: "port",
      group: "server",
      label: "Port",
      type: "number",
      default: 1433
    },
    {
      name: "database",
      group: "server",
      label: "Database",
      type: "string",
      required: true,
      placeholder: "mydb"
    },
    {
      name: "user",
      group: "credentials",
      label: "User",
      type: "string",
      required: true,
      placeholder: "dbuser"
    },
    {
      name: "password",
      group: "credentials",
      label: "Password",
      type: "password"
    },
    {
      name: "pool.max",
      means: "poolSize",
      group: "options",
      label: "Pool size",
      type: "number",
      default: 10,
      help: "Maximum number of connections kept open towards the database"
    },
    {
      name: "connectionTimeout",
      means: "connectTimeoutMs",
      group: "options",
      label: "Connection timeout (ms)",
      type: "number",
      default: 30000
    },
    {
      name: "options.encrypt",
      group: "options",
      label: "Encrypted connection",
      type: "boolean",
      default: true
    },
    {
      name: "options.trustServerCertificate",
      group: "options",
      label: "Trust the server certificate",
      type: "boolean",
      default: false,
      help: "Skips certificate validation: for development only"
    }
  ];


  constructor(parent, config)
  {
    super(parent, config);
    //
    this.moduleName = "mssql";
  }


  /** @inheritdoc */
  _addDriverOptions(options)
  {
    // Date parsed with local timezone
    options.options ||= {};
    options.options.useUTC = false;
  }


  /**
   * Opens a connection to the SQL Server database.
   * Connects the pool if not already connected and returns an empty connection object.
   * If the connect attempt fails with a signature typical of a TLS handshake mismatch
   * (modern Node defaults to TLS 1.2 minimum; SQL Server <= 2014 12.0.4439.1 and some
   * 2016 installs only speak TLS 1.0/1.1) the original error is rewrapped with an
   * actionable hint pointing to `cryptoCredentialsDetails.minVersion`.
   * @private
   * @returns {Promise<Object>} Empty connection object (pool manages connections internally)
   */
  async _openConnection()
  {
    try {
      await this.pool.connect();
    }
    catch (e) {
      let msg = e?.message || "";
      if (/cannot call write after a stream was destroyed|wrong version number|tlsv1 alert/i.test(msg)) {
        let hint = new Error(`${msg} - this may indicate a TLS version mismatch with an older SQL Server. Set "cryptoCredentialsDetails": {"minVersion": "TLSv1"} inside connectionOptions.options for datamodel '${this.name}', or upgrade SQL Server. See https://support.microsoft.com/en-us/help/3135244`);
        hint.cause = e;
        throw hint;
      }
      throw e;
    }
    return {};
  }


  /**
   * Initializes the SQL Server connection pool.
   * Sets up error handler to clean up pool on connection errors.
   * @private
   * @returns {Promise<Object>} SQL Server connection pool instance
   */
  async _initPool()
  {
    let pool = new mssql.ConnectionPool(this.connectionOptions);
    //
    pool.on("error", () => delete this.pool);
    //
    return pool;
  }


  /**
   * Closes the connection to the SQL Server database.
   * SQL Server pool manages connections internally, so this is a no-op.
   * @private
   * @param {Object} conn - Connection object (not used)
   */
  async _closeConnection(conn)
  {
  }


  /** @inheritdoc */
  async _discardConnection(conn)
  {
    // Outside a transaction the pool has already taken back the connection of each request
    if (conn.transaction)
      this.discardTransaction(conn.transaction, conn.transaction._acquiredConnection);
  }


  /**
   * Closes the physical connection of a transaction: the server session ends and rolls it back. The
   * pool does not hand out a closed connection, it destroys it when validating it
   * @param {Object} tr - SQL Server transaction
   * @param {Object} [physical] - Connection the transaction had acquired, none if the server aborted it
   */
  discardTransaction(tr, physical)
  {
    physical?.close();
    //
    // Still held by the transaction: the pool has to take it back to stop counting it
    if (tr._acquiredConnection) {
      tr._acquiredConnection = null;
      tr.parent.release(physical);
    }
  }


  /**
   * Closes the SQL Server connection pool and releases all resources.
   * @private
   */
  async _closePool()
  {
    await this.pool.close();
  }


  /**
   * Executes a SQL command on the SQL Server database.
   * Automatically adds SCOPE_IDENTITY() for INSERT statements to retrieve identity values.
   * @private
   * @param {Object} conn - Connection object with optional transaction
   * @param {Object} msg - Message containing SQL and parameters
   * @param {String} msg.sql - SQL statement to execute
   * @param {Array} [msg.pars] - Query parameters
   * @param {Object} [msg.options] - returnsRows is true when the caller reads rows and not the outcome of a write
   * @returns {Promise<Object>} Result set with cols, rows, rowsAffected, and insertId
   */
  async _execute(conn, msg)
  {
    let sql = msg.sql;
    //
    let req = new mssql.Request(conn.transaction || this.pool);
    //
    // Only for an INSERT: the same text can be in the body of a trigger or in a literal.
    // Not for a caller that reads the rows of an OUTPUT clause: they would be left out of the answer
    if (!msg.options?.returnsRows && sql.toLowerCase().trim().startsWith("insert into ")) {
      req.multiple = true;
      sql += "; select SCOPE_IDENTITY() as Counter";
    }
    //
    // Add input parameters
    let parameters = msg.pars || [];
    for (let i = 0; i < parameters.length; i++)
      req.input("P" + (i + 1), parameters[i]);
    //
    // Execute the statement
    let result;
    conn.request = req;
    try {
      result = await req.query(sql);
    }
    finally {
      delete conn.request;
    }
    //
    // The driver lists the counts in the order the server sends them, and those of the triggers
    // come before the one of the statement. So the statement is the last count, or the one
    // before the SCOPE_IDENTITY() select
    let count = result.rowsAffected[result.rowsAffected.length - (req.multiple ? 2 : 1)];
    //
    let rs = {};
    if (result.recordset && !req.multiple) {
      // An UPDATE or DELETE can return rows too (OUTPUT clause, or a trigger with a select)
      if (/^\s*(update|delete)\s/i.test(sql))
        rs.rowsAffected = count;
      //
      // Serialize rows
      rs.cols = Object.keys(result.recordset.columns);
      rs.rows = [];
      for (let i = 0; i < result.recordset.length; i++) {
        let row = [];
        rs.rows.push(row);
        for (let j = 0; j < rs.cols.length; j++)
          row.push(this.convertValue(result.recordset[i][rs.cols[j]], result.recordset.columns[rs.cols[j]]));
      }
    }
    else {
      // Serialize extra info
      rs.rowsAffected = count;
      //
      // The identity is in the last recordset, after those of an OUTPUT clause or of a trigger
      let row = result.recordsets?.at(-1)?.[0];
      if (row && Object.prototype.hasOwnProperty.call(row, "Counter"))
        rs.insertId = row.Counter;
    }
    //
    return rs;
  }


  /**
   * Asks the server to stop the request of a connection (attention signal)
   * @private
   * @param {Object} conn - Connection running the request
   */
  async _cancel(conn)
  {
    conn.request?.cancel();
  }


  /**
   * Converts SQL Server-specific data types to JavaScript values.
   * Handles various date/time formats based on SQL Server column types.
   * @param {*} value - Raw value from SQL Server database
   * @param {Object} colDef - Column definition with type information
   * @returns {*} Converted JavaScript value
   * @override
   */
  convertValue(value, colDef)
  {
    if (value instanceof Date) {
      switch (colDef.type) {
        case mssql.DATE:
        {
          let v = value.getFullYear() + "-";
          v += (value.getMonth() + 1).toString().padStart(2, "0") + "-";
          v += value.getDate().toString().padStart(2, "0");
          return v;
        }

        case mssql.TIME:
        {
          let v = value.getHours().toString().padStart(2, "0") + ":";
          v += value.getMinutes().toString().padStart(2, "0") + ":";
          v += value.getSeconds().toString().padStart(2, "0") + ".";
          v += value.getMilliseconds().toString().padStart(3, "0");
          return v;
        }

        case mssql.DATETIME:
        case mssql.DATETIME2:
        case mssql.SMALLDATETIME:
        {
          let v = value.getFullYear() + "-";
          v += (value.getMonth() + 1).toString().padStart(2, "0") + "-";
          v += value.getDate().toString().padStart(2, "0") + " ";
          v += value.getHours().toString().padStart(2, "0") + ":";
          v += value.getMinutes().toString().padStart(2, "0") + ":";
          v += value.getSeconds().toString().padStart(2, "0") + ".";
          v += value.getMilliseconds().toString().padStart(3, "0");
          return v;
        }

        case mssql.DATETIMEOFFSET:
          return value.toISOString();
      }
    }
    //
    return super.convertValue(value);
  }


  /**
   * Begins a new database transaction.
   * Sets up rollback event handler to warn if transaction is aborted unexpectedly.
   * @private
   * @param {Object} conn - Connection object
   * @returns {Promise<Object>} SQL Server transaction object
   */
  async _beginTransaction(conn)
  {
    let tr = new mssql.Transaction(this.pool);
    await tr.begin();
    //
    tr._onRollback = () => this.parent.log("WARNING", `transaction on ${this.name} aborted unexpectedly`);
    tr.on("rollback", tr._onRollback);
    //
    return tr;
  }


  /**
   * Commits the current database transaction.
   * @private
   * @param {Object} conn - Connection object with active transaction
   */
  async _commitTransaction(conn)
  {
    await this.endTransaction(conn.transaction, "commit");
  }


  /**
   * Rolls back the current database transaction.
   * Removes the rollback event handler before executing the rollback.
   * @private
   * @param {Object} conn - Connection object with active transaction
   */
  async _rollbackTransaction(conn)
  {
    let handler = conn.transaction._onRollback;
    if (handler)
      conn.transaction.off("rollback", handler);
    await this.endTransaction(conn.transaction, "rollback");
  }


  /**
   * Commits or rolls back a transaction. When the command fails the driver gives the connection back to
   * the pool by itself, maybe with the transaction still open: it is closed at once, because by the time
   * the cloud application asks to discard it the pool may have handed it to someone else
   * @param {Object} tr - SQL Server transaction
   * @param {String} command - "commit" or "rollback"
   */
  async endTransaction(tr, command)
  {
    let physical = tr._acquiredConnection;
    try {
      await tr[command]();
    }
    catch (e) {
      this.discardTransaction(tr, physical);
      throw e;
    }
  }


  /**
   * Appends the tedious transport version to the driver descriptor, so a
   * mssql/tedious skew (the cause of the rollback-listener error) is visible.
   * @returns {String} Driver descriptor, e.g. "mssql@12.2.1, tedious@19.2.1"
   * @override
   */
  getDriverInfo()
  {
    let info = super.getDriverInfo();
    try {
      info += `, tedious@${require("tedious/package.json").version}`;
    }
    catch {
      // tedious version not resolvable
    }
    //
    return info;
  }


  /**
   * Gets the SQL Server parameter placeholder name for prepared statements.
   * SQL Server uses at-sign prefixed named parameters (@P1, @P2, etc.).
   * @param {Number} index - Zero-based parameter index
   * @returns {String} Parameter placeholder (e.g., "@P1", "@P2")
   * @override
   */
  getParameterName(index)
  {
    return `@P${index + 1}`;
  }
}


// Export module for node
module.exports = SQLServer;
