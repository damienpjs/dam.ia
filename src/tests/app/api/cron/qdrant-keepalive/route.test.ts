import fs from "fs"
import path from "path"
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { GET } from "@/app/api/cron/qdrant-keepalive/route"
import { createQdrantClient } from "@/lib/rag/qdrant"
import { COLLECTION_NAME } from "@/constants/rag"

vi.mock("@/lib/rag/qdrant", () => ({
  createQdrantClient: vi.fn(),
}))

const ROUTE_PATH = "/api/cron/qdrant-keepalive"
const SECRET = "test-cron-secret"

interface IVercelCron {
  path: string
  schedule: string
}

interface IVercelConfig {
  crons: IVercelCron[]
}

function buildRequest(authorization?: string): Request {
  return new Request(`http://localhost:3000${ROUTE_PATH}`, {
    headers: authorization ? { authorization } : {},
  })
}

describe("GET /api/cron/qdrant-keepalive", () => {
  const count = vi.fn()

  beforeEach(() => {
    vi.clearAllMocks()
    vi.stubEnv("CRON_SECRET", SECRET)
    vi.mocked(createQdrantClient).mockReturnValue({ count } as unknown as ReturnType<typeof createQdrantClient>)
  })

  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it("compte les points de la collection et renvoie le total", async () => {
    count.mockResolvedValue({ count: 87 })

    const response = await GET(buildRequest(`Bearer ${SECRET}`))

    expect(response.status).toBe(200)
    expect(response.headers.get("Content-Type")).toBe("application/json")
    expect(response.headers.get("Cache-Control")).toBe("no-store")
    expect(await response.json()).toEqual({ points: 87 })
    expect(count).toHaveBeenCalledWith(COLLECTION_NAME, { exact: true })
  })

  it("refuse un appel sans en-tête Authorization", async () => {
    const response = await GET(buildRequest())

    expect(response.status).toBe(401)
    expect(await response.json()).toEqual({ error: "Unauthorized" })
    expect(createQdrantClient).not.toHaveBeenCalled()
  })

  it("refuse un appel avec un mauvais secret", async () => {
    const response = await GET(buildRequest("Bearer mauvais-secret"))

    expect(response.status).toBe(401)
    expect(createQdrantClient).not.toHaveBeenCalled()
  })

  it("refuse tout appel quand CRON_SECRET n'est pas défini", async () => {
    vi.stubEnv("CRON_SECRET", "")

    // Sans garde, « Bearer » suivi d'un secret vide passerait la comparaison.
    const response = await GET(buildRequest("Bearer "))

    expect(response.status).toBe(401)
    expect(createQdrantClient).not.toHaveBeenCalled()
  })

  it("renvoie 502 quand Qdrant ne répond pas", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {})
    count.mockRejectedValue(new Error("cluster suspended"))

    const response = await GET(buildRequest(`Bearer ${SECRET}`))

    expect(response.status).toBe(502)
    expect(await response.json()).toEqual({ error: "Qdrant unreachable" })
    expect(consoleError).toHaveBeenCalled()
    consoleError.mockRestore()
  })

  it("renvoie 502 quand le client Qdrant ne peut pas être créé", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {})
    vi.mocked(createQdrantClient).mockImplementation(() => {
      throw new Error("QDRANT_URL is not defined")
    })

    const response = await GET(buildRequest(`Bearer ${SECRET}`))

    expect(response.status).toBe(502)
    consoleError.mockRestore()
  })
})

describe("vercel.json", () => {
  // Si la route est renommée sans mettre à jour vercel.json, le cron tombe en 404
  // sans bruit et le cluster Qdrant finit de nouveau suspendu.
  const config = JSON.parse(fs.readFileSync(path.join(process.cwd(), "vercel.json"), "utf-8")) as IVercelConfig
  const cron = config.crons.find((entry) => entry.path === ROUTE_PATH)

  it("planifie la route keepalive", () => {
    expect(cron).toBeDefined()
    expect(fs.existsSync(path.join(process.cwd(), "src/app", ROUTE_PATH, "route.ts"))).toBe(true)
  })

  it("l'appelle une fois par jour, le maximum permis par l'offre Hobby", () => {
    expect(cron?.schedule).toMatch(/^\d{1,2} \d{1,2} \* \* \*$/)
  })
})
