import "dotenv/config";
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

// ─── Helpers để sinh data giả lập ──────────────────────────────────────────
function randomInt(min: number, max: number): number {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

function pick<T>(arr: T[]): T {
  return arr[randomInt(0, arr.length - 1)];
}

function randomDateWithinDays(daysBack: number): string {
  const d = new Date();
  d.setDate(d.getDate() - randomInt(0, daysBack));
  return d.toISOString().slice(0, 19).replace("T", " ");
}

const FIRST_NAMES = ["An", "Binh", "Chi", "Dung", "Giang", "Hoa", "Khanh", "Lan", "Minh", "Nam", "Phuong", "Quang", "Son", "Thao", "Tuan", "Van", "Yen", "Hai", "Linh", "Trang"];
const LAST_NAMES = ["Nguyen", "Tran", "Le", "Pham", "Hoang", "Huynh", "Phan", "Vu", "Vo", "Dang", "Bui", "Do"];
const CITIES = ["Ho Chi Minh", "Ha Noi", "Da Nang", "Can Tho", "Hai Phong", "Nha Trang", "Hue", "Vung Tau"];

const CATEGORY_SEED = [
  { name: "Electronics", description: "Phones, laptops, and accessories" },
  { name: "Home Appliances", description: "Kitchen and household devices" },
  { name: "Books", description: "Fiction, non-fiction, and textbooks" },
  { name: "Fashion", description: "Clothing, shoes, and accessories" },
  { name: "Sports", description: "Sporting goods and outdoor gear" },
  { name: "Toys", description: "Toys and games for all ages" },
  { name: "Beauty", description: "Cosmetics and personal care" },
  { name: "Groceries", description: "Food and everyday essentials" },
];

const PRODUCT_ADJECTIVES = ["Premium", "Classic", "Pro", "Mini", "Deluxe", "Essential", "Advanced", "Compact", "Ultra", "Smart"];
const PRODUCT_NOUNS = ["Widget", "Gadget", "Device", "Kit", "Set", "Pack", "Unit", "Bundle", "Case", "Tool"];

const ORDER_STATUSES = ["Pending", "Processing", "Completed", "Cancelled"];

const REVIEW_COMMENTS = [
  "Great product, exactly as described.",
  "Good value for money.",
  "Shipping was fast, quality is decent.",
  "Not what I expected, a bit disappointed.",
  "Excellent! Will buy again.",
  "Average quality, works fine.",
  "Broke after a week, not durable.",
  "Perfect for daily use.",
  "Packaging could be better.",
  "Highly recommend to others.",
];

async function seed() {
  console.log("🚀 Starting database seeding...");

  try {
    // 1. Connect to master to create DB
    let pool = await sql.connect(masterDbConfig);
    console.log("✅ Connected to master database.");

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

    // ── Table: Categories ────────────────────────────────────────────────
    const hasCategories = await pool.request().query(`
      SELECT * FROM sysobjects WHERE name='Categories' AND xtype='U'
    `);
    if (hasCategories.recordset.length === 0) {
      console.log("⏳ Creating Categories...");
      await pool.request().query(`
        CREATE TABLE Categories (
          CategoryId INT IDENTITY(1,1) PRIMARY KEY,
          Name NVARCHAR(100) NOT NULL,
          Description NVARCHAR(255)
        );
      `);
      const values = CATEGORY_SEED.map((c) => `('${c.name}', '${c.description}')`).join(",\n");
      await pool.request().query(`INSERT INTO Categories (Name, Description) VALUES ${values};`);
      console.log(`✅ Categories created (${CATEGORY_SEED.length} rows).`);
    } else {
      console.log("✅ Categories already exists.");
    }

    // ── Table: Customers ─────────────────────────────────────────────────
    const hasCustomers = await pool.request().query(`
      SELECT * FROM sysobjects WHERE name='Customers' AND xtype='U'
    `);
    if (hasCustomers.recordset.length === 0) {
      console.log("⏳ Creating Customers...");
      await pool.request().query(`
        CREATE TABLE Customers (
          CustomerId INT IDENTITY(1,1) PRIMARY KEY,
          FullName NVARCHAR(100) NOT NULL,
          Email NVARCHAR(150) UNIQUE NOT NULL,
          Phone NVARCHAR(20),
          City NVARCHAR(50),
          CreatedAt DATETIME DEFAULT GETDATE()
        );
      `);
      const customerCount = 50;
      const usedEmails = new Set<string>();
      const rows: string[] = [];
      for (let i = 0; i < customerCount; i++) {
        const first = pick(FIRST_NAMES);
        const last = pick(LAST_NAMES);
        const fullName = `${last} ${first}`;
        let email = `${first.toLowerCase()}.${last.toLowerCase()}${i}@example.com`;
        while (usedEmails.has(email)) email = `${first.toLowerCase()}.${last.toLowerCase()}${i}${randomInt(1, 999)}@example.com`;
        usedEmails.add(email);
        const phone = `09${randomInt(10000000, 99999999)}`;
        const city = pick(CITIES);
        rows.push(`('${fullName}', '${email}', '${phone}', '${city}')`);
      }
      await pool.request().query(`INSERT INTO Customers (FullName, Email, Phone, City) VALUES ${rows.join(",\n")};`);
      console.log(`✅ Customers created (${customerCount} rows).`);
    } else {
      console.log("✅ Customers already exists.");
    }

    // ── Table: Products ──────────────────────────────────────────────────
    const hasProducts = await pool.request().query(`
      SELECT * FROM sysobjects WHERE name='Products' AND xtype='U'
    `);
    if (hasProducts.recordset.length === 0) {
      console.log("⏳ Creating Products...");
      await pool.request().query(`
        CREATE TABLE Products (
          ProductId INT IDENTITY(1,1) PRIMARY KEY,
          Name NVARCHAR(150) NOT NULL,
          CategoryId INT FOREIGN KEY REFERENCES Categories(CategoryId),
          Price DECIMAL(10,2) NOT NULL,
          StockQuantity INT NOT NULL DEFAULT 0,
          CreatedAt DATETIME DEFAULT GETDATE()
        );
      `);
      const productCount = 60;
      const rows: string[] = [];
      for (let i = 0; i < productCount; i++) {
        const name = `${pick(PRODUCT_ADJECTIVES)} ${pick(PRODUCT_NOUNS)} ${i + 1}`;
        const categoryId = randomInt(1, CATEGORY_SEED.length);
        const price = (randomInt(500, 50000) / 100).toFixed(2);
        const stock = randomInt(0, 200);
        rows.push(`('${name}', ${categoryId}, ${price}, ${stock})`);
      }
      await pool.request().query(`INSERT INTO Products (Name, CategoryId, Price, StockQuantity) VALUES ${rows.join(",\n")};`);
      console.log(`✅ Products created (${productCount} rows).`);
    } else {
      console.log("✅ Products already exists.");
    }

    // ── Table: Orders + OrderItems (sinh cùng lúc để Orders.TotalAmount khớp tổng OrderItems) ──
    const hasOrders = await pool.request().query(`
      SELECT * FROM sysobjects WHERE name='Orders' AND xtype='U'
    `);
    if (hasOrders.recordset.length === 0) {
      console.log("⏳ Creating Orders + OrderItems...");
      await pool.request().query(`
        CREATE TABLE Orders (
          OrderId INT IDENTITY(1,1) PRIMARY KEY,
          CustomerId INT FOREIGN KEY REFERENCES Customers(CustomerId),
          OrderDate DATETIME NOT NULL,
          Status NVARCHAR(50) NOT NULL,
          TotalAmount DECIMAL(10,2) NOT NULL
        );

        CREATE TABLE OrderItems (
          OrderItemId INT IDENTITY(1,1) PRIMARY KEY,
          OrderId INT FOREIGN KEY REFERENCES Orders(OrderId),
          ProductId INT FOREIGN KEY REFERENCES Products(ProductId),
          Quantity INT NOT NULL,
          UnitPrice DECIMAL(10,2) NOT NULL
        );
      `);

      const productRows = (await pool.request().query(`SELECT ProductId, Price FROM Products`)).recordset as {
        ProductId: number;
        Price: number;
      }[];
      const customerCountRow = (await pool.request().query(`SELECT COUNT(*) AS cnt FROM Customers`)).recordset[0];
      const customerTotal = customerCountRow.cnt as number;

      const orderCount = 150;
      const orderRows: string[] = [];
      const orderItemRows: string[] = [];

      for (let orderIdx = 1; orderIdx <= orderCount; orderIdx++) {
        const customerId = randomInt(1, customerTotal);
        const orderDate = randomDateWithinDays(180);
        const status = pick(ORDER_STATUSES);
        const itemCount = randomInt(1, 5);
        let total = 0;

        for (let j = 0; j < itemCount; j++) {
          const product = pick(productRows);
          const quantity = randomInt(1, 4);
          const unitPrice = Number(product.Price);
          total += quantity * unitPrice;
          orderItemRows.push(`(${orderIdx}, ${product.ProductId}, ${quantity}, ${unitPrice})`);
        }

        orderRows.push(`(${customerId}, '${orderDate}', '${status}', ${total.toFixed(2)})`);
      }

      // Orders phải insert trước với IDENTITY_INSERT tắt (mặc định tăng dần 1..orderCount,
      // khớp với OrderId dùng ở orderItemRows vì bảng đang rỗng lúc seed).
      await pool.request().query(`INSERT INTO Orders (CustomerId, OrderDate, Status, TotalAmount) VALUES ${orderRows.join(",\n")};`);
      console.log(`✅ Orders created (${orderCount} rows).`);

      // Insert theo batch 200 dòng/lần (giới hạn 1000 dòng/VALUES của SQL Server)
      const BATCH = 200;
      for (let i = 0; i < orderItemRows.length; i += BATCH) {
        const batch = orderItemRows.slice(i, i + BATCH);
        await pool.request().query(`INSERT INTO OrderItems (OrderId, ProductId, Quantity, UnitPrice) VALUES ${batch.join(",\n")};`);
      }
      console.log(`✅ OrderItems created (${orderItemRows.length} rows).`);
    } else {
      console.log("✅ Orders/OrderItems already exists.");
    }

    // ── Table: Reviews ───────────────────────────────────────────────────
    const hasReviews = await pool.request().query(`
      SELECT * FROM sysobjects WHERE name='Reviews' AND xtype='U'
    `);
    if (hasReviews.recordset.length === 0) {
      console.log("⏳ Creating Reviews...");
      await pool.request().query(`
        CREATE TABLE Reviews (
          ReviewId INT IDENTITY(1,1) PRIMARY KEY,
          ProductId INT FOREIGN KEY REFERENCES Products(ProductId),
          CustomerId INT FOREIGN KEY REFERENCES Customers(CustomerId),
          Rating INT NOT NULL,
          Comment NVARCHAR(255),
          CreatedAt DATETIME DEFAULT GETDATE()
        );
      `);

      const productTotal = (await pool.request().query(`SELECT COUNT(*) AS cnt FROM Products`)).recordset[0].cnt as number;
      const customerTotal = (await pool.request().query(`SELECT COUNT(*) AS cnt FROM Customers`)).recordset[0].cnt as number;

      const reviewCount = 120;
      const rows: string[] = [];
      for (let i = 0; i < reviewCount; i++) {
        const productId = randomInt(1, productTotal);
        const customerId = randomInt(1, customerTotal);
        const rating = randomInt(1, 5);
        const comment = pick(REVIEW_COMMENTS);
        rows.push(`(${productId}, ${customerId}, ${rating}, '${comment}')`);
      }
      await pool.request().query(`INSERT INTO Reviews (ProductId, CustomerId, Rating, Comment) VALUES ${rows.join(",\n")};`);
      console.log(`✅ Reviews created (${reviewCount} rows).`);
    } else {
      console.log("✅ Reviews already exists.");
    }

    // ── Sample Stored Procedure ──────────────────────────────────────────
    const hasProc = await pool.request().query(`
      SELECT * FROM sys.objects WHERE type = 'P' AND name = 'GetCustomerOrders'
    `);
    if (hasProc.recordset.length === 0) {
      await pool.request().query(`
        EXEC('
        CREATE PROCEDURE GetCustomerOrders
          @CustomerId INT
        AS
        BEGIN
          SELECT o.OrderId, o.TotalAmount, o.Status, o.OrderDate
          FROM Orders o
          WHERE o.CustomerId = @CustomerId;
        END
        ');
      `);
      console.log("✅ Stored procedure GetCustomerOrders created.");
    }

    console.log("🎉 Seeding completed successfully!");
    await pool.close();
  } catch (err) {
    console.error("❌ Seeding failed:", err);
    process.exit(1);
  }
}

seed();
