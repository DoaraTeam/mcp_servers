import sql from "mssql";

const dbConfig = {
  user: process.env.DB_USER || "sa",
  password: process.env.DB_PASSWORD || "123456Aa",
  server: process.env.DB_SERVER || "localhost",
  port: parseInt(process.env.DB_PORT || "1433"),
  options: {
    encrypt: false,
    trustServerCertificate: true,
  },
};

const masterDbConfig = { ...dbConfig, database: "master" };

async function seed() {
  console.log("🚀 Starting database seeding...");

  try {
    // 1. Connect to master to create DB
    let pool = await sql.connect(masterDbConfig);
    console.log("✅ Connected to master database.");

    // Check if DB exists, if not create it
    const dbCheck = await pool.request().query(`
      SELECT database_id FROM sys.databases WHERE Name = 'AgentSampleDB'
    `);

    if (dbCheck.recordset.length === 0) {
      console.log("⏳ Creating AgentSampleDB...");
      await pool.request().query("CREATE DATABASE AgentSampleDB");
      console.log("✅ Database AgentSampleDB created.");
    } else {
      console.log("✅ Database AgentSampleDB already exists.");
    }

    await pool.close();

    // 2. Connect to AgentSampleDB to create tables & seed data
    const sampleDbConfig = { ...dbConfig, database: "AgentSampleDB" };
    pool = await sql.connect(sampleDbConfig);
    console.log("✅ Connected to AgentSampleDB.");

    console.log("⏳ Creating tables and inserting data...");

    await pool.request().query(`
      -- Create Users Table
      IF NOT EXISTS (SELECT * FROM sysobjects WHERE name='Users' AND xtype='U')
      BEGIN
        CREATE TABLE Users (
          Id INT IDENTITY(1,1) PRIMARY KEY,
          FullName NVARCHAR(100),
          Email NVARCHAR(100) UNIQUE,
          Role NVARCHAR(50),
          CreatedAt DATETIME DEFAULT GETDATE()
        );

        INSERT INTO Users (FullName, Email, Role) VALUES 
        ('John Doe', 'john@example.com', 'Admin'),
        ('Jane Smith', 'jane@example.com', 'Customer'),
        ('Mike Ross', 'mike@example.com', 'Customer');
      END

      -- Create Orders Table
      IF NOT EXISTS (SELECT * FROM sysobjects WHERE name='Orders' AND xtype='U')
      BEGIN
        CREATE TABLE Orders (
          OrderId INT IDENTITY(1,1) PRIMARY KEY,
          UserId INT FOREIGN KEY REFERENCES Users(Id),
          TotalAmount DECIMAL(10,2),
          Status NVARCHAR(50),
          OrderDate DATETIME DEFAULT GETDATE()
        );

        INSERT INTO Orders (UserId, TotalAmount, Status) VALUES 
        (2, 150.50, 'Completed'),
        (2, 99.99, 'Pending'),
        (3, 1200.00, 'Processing');
      END
      
      -- Create a Sample Stored Procedure
      IF NOT EXISTS (SELECT * FROM sys.objects WHERE type = 'P' AND name = 'GetCustomerOrders')
      BEGIN
        EXEC('
        CREATE PROCEDURE GetCustomerOrders
          @CustomerId INT
        AS
        BEGIN
          SELECT o.OrderId, o.TotalAmount, o.Status, o.OrderDate
          FROM Orders o
          WHERE o.UserId = @CustomerId;
        END
        ');
      END
    `);

    console.log("🎉 Seeding completed successfully!");
    await pool.close();

  } catch (err) {
    console.error("❌ Seeding failed:", err);
  }
}

seed();
