
import express from "express";
import { createServer as createViteServer } from "vite";
import fs from "fs";
import path from "path";
import cors from "cors";
import { WebSocketServer, WebSocket } from "ws";
import { createServer } from "http";

const DATA_FILE = path.join(process.cwd(), "data.json");

// Initialize data file if it doesn't exist
if (!fs.existsSync(DATA_FILE)) {
  fs.writeFileSync(DATA_FILE, JSON.stringify({
    users: [],
    loans: [],
    notifications: [],
    budget: 30000000,
    rankProfit: 0
  }, null, 2));
}

function processSystemUpdates(data: any) {
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  let changed = false;

  // 1. Calculate fines
  data.loans = data.loans.map((loan: any) => {
    if (loan.status === 'ĐANG NỢ' || loan.status === 'CHỜ TẤT TOÁN' || loan.status === 'ĐANG GIẢI NGÂN') {
      const [d, m, y] = loan.date.split('/').map(Number);
      const dueDate = new Date(y, m - 1, d);
      dueDate.setHours(0, 0, 0, 0);

      if (today > dueDate) {
        const diffTime = today.getTime() - dueDate.getTime();
        const diffDays = Math.ceil(diffTime / (1000 * 60 * 60 * 24));
        
        const maxFine = loan.amount * 0.3;
        const calculatedFine = Math.floor(loan.amount * 0.001 * diffDays);
        const newFine = Math.min(maxFine, calculatedFine);

        if (loan.fine !== newFine) {
          changed = true;
          return { ...loan, fine: newFine, updatedAt: Date.now() };
        }
      }
    }
    return loan;
  });

  // 2. Handle rank demotion
  data.users = data.users.map((targetUser: any) => {
    if (targetUser.isAdmin) return targetUser;

    const userLoans = data.loans.filter((l: any) => 
      l.userId === targetUser.id && 
      (l.status === 'ĐANG NỢ' || l.status === 'CHỜ TẤT TOÁN' || l.status === 'ĐANG GIẢI NGÂN')
    );

    let maxDiffDays = 0;
    userLoans.forEach((loan: any) => {
      const [d, m, y] = loan.date.split('/').map(Number);
      const dueDate = new Date(y, m - 1, d);
      dueDate.setHours(0, 0, 0, 0);
      if (today > dueDate) {
        const diffTime = today.getTime() - dueDate.getTime();
        const diffDays = Math.ceil(diffTime / (1000 * 60 * 60 * 24));
        if (diffDays > maxDiffDays) maxDiffDays = diffDays;
      }
    });

    if (maxDiffDays > 0) {
      const rankOrder = ['standard', 'bronze', 'silver', 'gold', 'diamond'];
      let currentRank = targetUser.rank;
      let currentProgress = targetUser.rankProgress || 0;
      let remainingDays = maxDiffDays;

      if (currentRank === 'diamond') {
        currentRank = 'gold';
        currentProgress = 10;
        remainingDays -= 1;
      }

      while (remainingDays > 0 && currentRank !== 'standard') {
        if (currentProgress >= remainingDays) {
          currentProgress -= remainingDays;
          remainingDays = 0;
        } else {
          remainingDays -= (currentProgress + 1);
          const rankIdx = rankOrder.indexOf(currentRank);
          if (rankIdx > 0) {
            currentRank = rankOrder[rankIdx - 1];
            currentProgress = 10;
          } else {
            remainingDays = 0;
          }
        }
      }

      if (currentRank === 'standard' && remainingDays > 0) {
        currentProgress = Math.max(0, currentProgress - remainingDays);
        remainingDays = 0;
      }

      if (currentRank !== targetUser.rank || currentProgress !== targetUser.rankProgress) {
        let newLimit = targetUser.totalLimit;
        if (currentRank === 'standard') newLimit = 2000000;
        else if (currentRank === 'bronze') newLimit = 3000000;
        else if (currentRank === 'silver') newLimit = 4000000;
        else if (currentRank === 'gold') newLimit = 5000000;
        else if (currentRank === 'diamond') newLimit = 10000000;

        changed = true;
        return {
          ...targetUser,
          rank: currentRank,
          rankProgress: currentProgress,
          totalLimit: newLimit,
          balance: Math.min(newLimit, targetUser.balance),
          updatedAt: Date.now()
        };
      }
    }
    return targetUser;
  });

  return changed;
}

function readData() {
  try {
    const dataStr = fs.readFileSync(DATA_FILE, "utf-8");
    const data = JSON.parse(dataStr);
    if (processSystemUpdates(data)) {
      writeData(data);
    }
    return data;
  } catch (e) {
    return {
      users: [],
      loans: [],
      notifications: [],
      budget: 30000000,
      rankProfit: 0
    };
  }
}

function writeData(data: any) {
  try {
    fs.writeFileSync(DATA_FILE, JSON.stringify(data, null, 2));
  } catch (e) {
    console.error("Lỗi khi ghi file data:", e);
  }
}

async function startServer() {
  const app = express();
  const server = createServer(app);
  const wss = new WebSocketServer({ 
    server,
    maxPayload: 200 * 1024 * 1024 // 200MB
  });
  const PORT = 3000;

  const broadcast = (data: any) => {
    setImmediate(() => {
      try {
        const message = JSON.stringify({ type: 'UPDATE', data });
        wss.clients.forEach((client) => {
          if (client.readyState === WebSocket.OPEN) {
            try {
              client.send(message);
            } catch (e) {
              console.error("Lỗi gửi WebSocket:", e);
            }
          }
        });
      } catch (e) {
        console.error("Lỗi broadcast:", e);
      }
    });
  };

  wss.on('connection', (ws) => {
    console.log('Client connected to WebSocket');
    // Send initial data on connection
    ws.send(JSON.stringify({ type: 'INIT', data: readData() }));
  });

  console.log(`Starting server in ${process.env.NODE_ENV || 'development'} mode`);

  app.use((req, res, next) => {
    console.log(`${new Date().toISOString()} - ${req.method} ${req.url}`);
    next();
  });

  app.use(cors());
  app.use(express.json({ limit: '150mb' }));
  app.use(express.urlencoded({ limit: '150mb', extended: true }));

  // Error handler for JSON parsing
  app.use((err: any, req: any, res: any, next: any) => {
    if (err.type === 'entity.too.large') {
      console.error("Lỗi: Payload quá lớn");
      return res.status(413).json({ error: "Dữ liệu quá lớn, vui lòng thử lại với ảnh nhỏ hơn." });
    }
    if (err instanceof SyntaxError && 'status' in err && err.status === 400 && 'body' in err) {
      console.error("Lỗi: JSON không hợp lệ");
      return res.status(400).json({ error: "Dữ liệu gửi lên không hợp lệ." });
    }
    next(err);
  });

  // Health check
  app.get("/health", (req, res) => {
    res.send("OK");
  });

  // API Routes
  app.get("/api/data", (req, res) => {
    try {
      const data = readData();
      res.json(data);
    } catch (e) {
      console.error("Lỗi trong /api/data:", e);
      res.status(500).json({ error: "Internal Server Error" });
    }
  });

  app.post("/api/sync", (req, res) => {
    try {
      const data = readData();
      const { users, loans, notifications, budget, rankProfit } = req.body;
      let changed = false;

      if (users) {
        const userMap = new Map(data.users.map((u: any) => [u.id, u]));
        users.forEach((u: any) => {
          if (!u.id) return;
          const existing = userMap.get(u.id) as any;
          if (!existing || (u.updatedAt && (!existing.updatedAt || u.updatedAt > existing.updatedAt))) {
            userMap.set(u.id, u);
            changed = true;
          }
        });
        
        const mergedUsers = Array.from(userMap.values());
        mergedUsers.sort((a: any, b: any) => (b.updatedAt || 0) - (a.updatedAt || 0));
        
        const uniqueUsers: any[] = [];
        const seenPhones = new Set();
        for (const u of mergedUsers) {
          const user = u as any;
          if (!user.phone || !seenPhones.has(user.phone)) {
            if (user.phone) seenPhones.add(user.phone);
            uniqueUsers.push(user);
          }
        }
        data.users = uniqueUsers;
      }

      if (loans) {
        const loanMap = new Map(data.loans.map((l: any) => [l.id, l]));
        loans.forEach((l: any) => {
          if (!l.id) return;
          const existing = loanMap.get(l.id) as any;
          if (!existing || (l.updatedAt && (!existing.updatedAt || l.updatedAt > existing.updatedAt))) {
            loanMap.set(l.id, l);
            changed = true;
          }
        });
        data.loans = Array.from(loanMap.values());
      }

      if (notifications) {
        const notifMap = new Map(data.notifications.map((n: any) => [n.id, n]));
        notifications.forEach((n: any) => {
          if (!n.id) return;
          if (!notifMap.has(n.id)) {
            notifMap.set(n.id, n);
            changed = true;
          }
        });
        data.notifications = Array.from(notifMap.values())
          .sort((a: any, b: any) => b.id.localeCompare(a.id))
          .slice(0, 500);
      }

      if (budget !== undefined && data.budget !== budget) {
        data.budget = budget;
        changed = true;
      }
      if (rankProfit !== undefined && data.rankProfit !== rankProfit) {
        data.rankProfit = rankProfit;
        changed = true;
      }

      if (changed) {
        writeData(data);
        broadcast(data);
      }
      res.json({ success: true });
    } catch (e) {
      console.error("Lỗi trong /api/sync:", e);
      res.status(500).json({ error: "Internal Server Error" });
    }
  });

  app.post("/api/register", (req, res) => {
    try {
      console.log("Nhận yêu cầu đăng ký mới cho số:", req.body.phone);
      const data = readData();
      const newUser = req.body;
      
      if (!newUser.phone) {
        return res.status(400).json({ error: "Phone number is required" });
      }

      const existingUser = data.users.find((u: any) => u.phone === newUser.phone);
      if (existingUser) {
        return res.status(400).json({ error: "Số điện thoại này đã được đăng ký." });
      }

      data.users.push(newUser);
      writeData(data);
      broadcast(data);
      res.json({ success: true, user: newUser });
    } catch (e) {
      console.error("Lỗi trong /api/register:", e);
      res.status(500).json({ error: "Internal Server Error" });
    }
  });

  app.delete("/api/users/:id", (req, res) => {
    const data = readData();
    const userId = req.params.id;
    data.users = data.users.filter((u: any) => u.id !== userId);
    data.loans = data.loans.filter((l: any) => l.userId !== userId);
    data.notifications = data.notifications.filter((n: any) => n.userId !== userId);
    writeData(data);
    broadcast(data);
    res.json({ success: true });
  });

  // Vite middleware for development
  const distPath = path.join(process.cwd(), "dist");
  const useVite = process.env.NODE_ENV !== "production" || !fs.existsSync(distPath);

  if (useVite) {
    console.log("Using Vite middleware");
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    console.log("Serving static files from dist");
    app.use(express.static(distPath));
    app.get("*", (req, res) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  // Global error handler - MUST be after all routes
  app.use((err: any, req: any, res: any, next: any) => {
    console.error("Lỗi Server chưa xử lý:", err);
    res.status(500).json({ 
      error: "Lỗi hệ thống nội bộ", 
      message: process.env.NODE_ENV === 'development' ? err.message : undefined 
    });
  });

  server.listen(PORT, "0.0.0.0", () => {
    console.log(`Server running on http://localhost:${PORT}`);
  });
}

startServer();
