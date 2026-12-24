/*
 * Instant Developer Cloud
 * Copyright Pro Gamma Spa 2000-2021
 * All rights reserved
 */

const DataModel = require("./datamodel");


/**
 * @class MySQL
 * @classdesc
 * MySQL database connector implementation for the Cloud Connector.
 * Provides MySQL-specific database operations including connection management,
 * transaction handling, and query execution. Uses mysql2/promise driver for
 * async/await support and connection pooling.
 *
 * Key features:
 * - **Connection pooling**: Efficient connection management via mysql2
 * - **Transaction support**: Full ACID transaction support
 * - **Date handling**: Automatic conversion of dates to strings
 * - **Native async/await**: Uses mysql2/promise for modern async patterns
 * - **Prepared statements**: Support for parameterized queries
 *
 * @extends DataModel
 * @param {CloudServer} parent - Parent CloudServer instance
 * @param {Object} config - MySQL configuration
 * @param {String} config.name - Name of this datamodel instance
 * @param {String} config.APIKey - API key for authentication
 * @param {Object} config.connectionOptions - MySQL connection parameters
 * @param {String} config.connectionOptions.host - Database host
 * @param {Number} config.connectionOptions.port - Database port
 * @param {String} config.connectionOptions.database - Database name
 * @param {String} config.connectionOptions.user - Database user
 * @param {String} config.connectionOptions.password - Database password
 */
class MySQL extends DataModel
{
  /** @inheritdoc */
  static connectionOptionsSchema = [
    {
      name: "host",
      means: "server",
      group: "server",
      label: "Host",
      type: "string",
      required: true,
      default: "localhost"
    },
    {
      name: "port",
      group: "server",
      label: "Port",
      type: "number",
      default: 3306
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
      name: "connectionLimit",
      means: "poolSize",
      group: "options",
      label: "Pool size",
      type: "number",
      default: 10,
      help: "Maximum number of connections kept open towards the database"
    },
    {
      name: "connectTimeout",
      means: "connectTimeoutMs",
      group: "options",
      label: "Connection timeout (ms)",
      type: "number",
      default: 30000
    }
  ];


  constructor(parent, config)
  {
    super(parent, config);
    //
    this.moduleName = "mysql2/promise";
  }


  /** @inheritdoc */
  _addDriverOptions(options)
  {
    // Date, time and datetime -> string
    options.dateStrings = true;
    //
    // How many prepared statements each connection keeps open on the server: mysql2 closes the least
    // recently used beyond it, and its own default (16000 for each connection) would reach the limit of
    // the server, max_prepared_stmt_count, which is one for all the connections. The configuration can say otherwise
    options.maxPreparedStatements ??= MySQL.maxPreparedStatements;
  }


  /**
   * Opens a connection to the MySQL database from the connection pool, and takes from its session
   * whether the backslash escapes inside a literal
   * @private
   * @returns {Promise<Object>} Database connection object from the pool
   * @throws {Error} Connection errors from the MySQL driver
   */
  async _openConnection()
  {
    let conn = await this.pool.getConnection();
    //
    // The mode is read once for each physical connection, after the login: the handshake carries the
    // global one, and the server can change it before the first command (init_connect). With it the
    // server the connection has reached, which a request to stop its statement must reach too
    if (conn.connection[MySQL.noBackslashEscapesKey] === undefined) {
      try {
        let [rows] = await conn.query("select @@session.sql_mode as sqlMode");
        conn.connection[MySQL.noBackslashEscapesKey] = /\bNO_BACKSLASH_ESCAPES\b/i.test(rows[0].sqlMode);
        conn.connection[MySQL.serverKey] = await MySQL.readServer(conn);
      }
      catch (e) {
        conn.release();
        throw e;
      }
    }
    return conn;
  }


  /**
   * Tells the cloud application whether the session runs with NO_BACKSLASH_ESCAPES: it decides how the
   * application writes a literal
   * @private
   * @param {Object} conn - Connection just opened
   * @returns {Object} Session information
   */
  _describeSession(conn)
  {
    return {noBackslashEscapes: conn.connection[MySQL.noBackslashEscapesKey]};
  }


  /**
   * Initializes the MySQL connection pool using mysql2/promise.
   * @private
   * @returns {Promise<Object>} MySQL connection pool instance
   */
  async _initPool()
  {
    return global["mysql2/promise"].createPool(this.connectionOptions);
  }


  /**
   * Closes the current database connection and returns it to the pool.
   * @private
   * @param {Object} conn - MySQL connection object to close
   */
  async _closeConnection(conn)
  {
    try {
      conn.release();
    }
    catch {
      // Ensure the connection is destroyed if release fails
      // This removes corrupted connections from the pool
      try {
        conn.destroy();
      }
      catch {
        // Ignore destroy errors - connection is already broken
      }
      // Don't re-throw - we've handled the error by destroying the connection
    }
  }


  /** @inheritdoc */
  async _discardConnection(conn)
  {
    // destroy() of the connection would only end the socket, leaving a running statement without an
    // answer: an error on the socket fails it, makes the pool drop the connection and closes it
    conn.connection.stream.destroy(new Error("Connection discarded"));
  }


  /**
   * Closes the MySQL connection pool and releases all resources.
   * @private
   */
  async _closePool()
  {
    await this.pool.end();
  }


  /**
   * Executes a SQL command on the MySQL database.
   * Handles result set serialization and metadata extraction.
   * @private
   * @param {Object} conn - MySQL connection object
   * @param {Object} msg - Message containing SQL and parameters
   * @param {String} msg.sql - SQL statement to execute
   * @param {Array} [msg.pars] - Query parameters
   * @param {Object} [msg.options] - bindOnly keeps the values out of the text of the command
   * @returns {Promise<Object>} Result set with cols, rows, rowsAffected, and insertId
   */
  async _execute(conn, msg)
  {
    // query writes the values into the text on the client, protected by the backslash: a session with
    // NO_BACKSLASH_ESCAPES does not read it, so there a prepared statement binds them on the server.
    // Where query writes NULL for undefined, execute refuses it
    let result, fields;
    if (msg.pars?.length && (msg.options?.bindOnly || conn.connection[MySQL.noBackslashEscapesKey])) {
      [result, fields] = await conn.execute(msg.sql, msg.pars.map(p => p === undefined ? null : p));
      MySQL.readFloatsAsText(result, fields);
    }
    else
      [result, fields] = await conn.query(msg.sql, msg.pars);
    //
    let rs = {
      cols: [],
      rows: []
    };
    //
    if (result) {
      // Serialize rows
      for (let i = 0; i < result.length; i++) {
        let row = [];
        rs.rows.push(row);
        //
        if (i === 0)
          rs.cols = Object.keys(result[i]);
        //
        for (let j = 0; j < rs.cols.length; j++)
          row.push(this.convertValue(result[i][rs.cols[j]], fields[j]));
      }
      //
      // Serialize extra info
      rs.rowsAffected = result.affectedRows;
      rs.insertId = result.insertId;
    }
    //
    return rs;
  }


  /**
   * Stops the statement of a connection on the server (KILL QUERY of its thread)
   * @private
   * @param {Object} conn - MySQL connection running the statement
   */
  async _cancel(conn)
  {
    // The connection of the statement is busy with it, and the pool may have no other one free: the
    // request travels on a connection of its own. A thread id names a session of one server: where the
    // request reaches another one, or the server does not say which it is, the id may be of a
    // statement of someone else, and the statement runs to its end
    let server = conn.connection[MySQL.serverKey];
    let client = await global["mysql2/promise"].createConnection(this.connectionOptions);
    try {
      if (!server || await MySQL.readServer(client) !== server)
        throw new Error("the request to stop it would not reach the server running it");
      await client.query(`KILL QUERY ${Number(conn.connection.threadId)}`);
    }
    finally {
      await client.end();
    }
  }


  /**
   * Begins a database transaction on the MySQL connection.
   * @private
   * @param {Object} conn - MySQL connection object
   * @throws {Error} Transaction start errors
   */
  async _beginTransaction(conn)
  {
    await conn.beginTransaction();
  }


  /**
   * Commits the current database transaction.
   * @private
   * @param {Object} conn - MySQL connection object
   * @throws {Error} Transaction commit errors
   */
  async _commitTransaction(conn)
  {
    await conn.commit();
  }


  /**
   * Rolls back the current database transaction.
   * @private
   * @param {Object} conn - MySQL connection object
   * @throws {Error} Transaction rollback errors
   */
  async _rollbackTransaction(conn)
  {
    await conn.rollback();
  }
}


/**
 * Where a physical connection keeps whether its session runs with NO_BACKSLASH_ESCAPES
 * @type {Symbol}
 */
MySQL.noBackslashEscapesKey = Symbol("noBackslashEscapes");


/**
 * Where a physical connection keeps the server it reached (readServer)
 * @type {Symbol}
 */
MySQL.serverKey = Symbol("server");


/**
 * Reads which server a connection has reached, as the server itself says on it: behind a proxy or a
 * balancer the thread id of the handshake may be another one, and there nothing is said
 * @param {Object} conn - Connection, idle
 * @returns {Promise<String|null>} host:port:server_id, or null when it cannot be told
 */
MySQL.readServer = async function (conn)
{
  try {
    let [[row]] = await conn.query("select @@hostname as host, @@port as port, @@server_id as id, connection_id() as thread");
    if (row?.host == null || row.port == null || Number(row.thread) !== conn.threadId)
      return null;
    return `${row.host}:${row.port}:${row.id}`;
  }
  catch {
    return null;
  }
};


/**
 * Gives the FLOAT columns of the rows read by execute the values query reads. The binary protocol
 * carries the double of the stored binary value (1.1 comes as 1.100000023841858), the text protocol
 * the text MySQL writes: 6 significant digits, or the decimals of the column when it declares them.
 * Without this the same column reads two ways, whether the command has values or not
 * @param {Object[]} rows - Rows read by execute; nothing to do for the outcome of a write
 * @param {Object[]} [fields] - Their columns, as mysql2 describes them
 */
MySQL.readFloatsAsText = function (rows, fields)
{
  // A row keeps, of the columns with the same name, the last one: its column is the one that counts
  let columns = new Map(fields?.map(f => [f.name, f]));
  let floats = [...columns.values()].filter(f => f.type === 4); // FLOAT
  if (!floats.length || !Array.isArray(rows))
    return;
  //
  // 31 is the decimals of a column that does not declare them
  for (let row of rows) {
    for (let f of floats) {
      let value = row[f.name];
      if (typeof value === "number")
        row[f.name] = parseFloat(f.decimals < 31 ? value.toFixed(f.decimals) : value.toPrecision(6));
    }
  }
};


/**
 * How many prepared statements each connection keeps open on the server
 * @type {Number}
 */
MySQL.maxPreparedStatements = 100;


// Export module for node
module.exports = MySQL;
