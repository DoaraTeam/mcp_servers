import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mockPool = { close: vi.fn().mockResolvedValue(undefined) };
const mockConnect = vi.fn().mockResolvedValue(mockPool);

vi.mock("mssql", () => ({
  default: { connect: (...args: unknown[]) => mockConnect(...args) },
}));

const { getDbPool } = await import("@/tools/sql_server/utils/db.js");

const IDLE_TIMEOUT_MS = 30 * 60 * 1000; // mặc định DB_POOL_IDLE_TIMEOUT_MS khi không set env

describe("getDbPool (Giai đoạn 4, Step 4 — idle timeout tự dọn pool)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mockConnect.mockClear();
    mockPool.close.mockClear();
    mockConnect.mockResolvedValue(mockPool);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("reuses the same cached pool for repeated calls with the same config", async () => {
    await getDbPool({ host: "db-reuse" });
    await getDbPool({ host: "db-reuse" });

    expect(mockConnect).toHaveBeenCalledTimes(1);
  });

  it("closes and evicts a pool after IDLE_TIMEOUT_MS of no use, then creates a fresh pool on the next call", async () => {
    await getDbPool({ host: "db-idle" });
    expect(mockConnect).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(IDLE_TIMEOUT_MS + 1);

    expect(mockPool.close).toHaveBeenCalledTimes(1);

    await getDbPool({ host: "db-idle" });
    expect(mockConnect).toHaveBeenCalledTimes(2);
  });

  it("resets the idle timer on each use — a pool accessed again before the timeout never gets closed", async () => {
    await getDbPool({ host: "db-active" });
    await vi.advanceTimersByTimeAsync(IDLE_TIMEOUT_MS - 5 * 60 * 1000);

    await getDbPool({ host: "db-active" }); // dùng lại -> reset đồng hồ idle
    await vi.advanceTimersByTimeAsync(IDLE_TIMEOUT_MS - 5 * 60 * 1000);

    expect(mockPool.close).not.toHaveBeenCalled();
    expect(mockConnect).toHaveBeenCalledTimes(1); // vẫn 1 pool duy nhất, không tạo lại
  });

  it("does not leave a dangling idle timer for a pool whose connect() failed", async () => {
    mockConnect.mockRejectedValueOnce(new Error("connect refused"));
    await expect(getDbPool({ host: "db-fail" })).rejects.toThrow("connect refused");

    // Không còn timer nào treo lơ lửng cho lần connect lỗi ở trên — advance
    // hết ngưỡng idle không được đóng nhầm pool MỚI (đang connect() thành công) bên dưới.
    mockConnect.mockResolvedValueOnce(mockPool);
    await getDbPool({ host: "db-fail" });
    await vi.advanceTimersByTimeAsync(IDLE_TIMEOUT_MS - 1);

    expect(mockPool.close).not.toHaveBeenCalled();
  });
});
