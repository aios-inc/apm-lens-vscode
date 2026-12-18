import { describe, expect, it } from "vitest";
import { joinPaths, parseSource, type Target } from "../../src/parser";
import { rawResourceName } from "../../src/resources";

const summary = (targets: Target[]) =>
  targets.map((t) => `${t.line}:${t.kind}:${rawResourceName(t)}`);

describe("parseSource", () => {
  it("reads routing-controllers controllers", () => {
    const src = `
import { JsonController, Get, Post, Param, Body, Authorized } from "routing-controllers";

@JsonController("/tickets")
export class TicketController {
  constructor(private readonly tickets: TicketService) {}

  @Get()
  list() { return []; }

  @Authorized()
  @Get("/:id")
  one(@Param("id") id: string) { return id; }

  @Post("/")
  create(@Body() body: unknown) { return body; }

  private helper() { return 1; }
}
`;
    const { hasControllers, targets } = parseSource(src);
    expect(hasControllers).toBe(true);
    expect(summary(targets)).toEqual([
      "7:route:GET /tickets",
      // The lens goes on the first decorator, not the @Get line.
      "10:route:GET /tickets/:id",
      "14:route:POST /tickets",
      "17:method:TicketController.helper",
    ]);
  });

  it("applies the route prefix", () => {
    const src = `
@JsonController("tickets")
class T { @Get(":id") one() {} }
`;
    expect(summary(parseSource(src, "t.ts", "/api/").targets)).toEqual([
      "2:route:GET /api/tickets/:id",
    ]);
  });

  it("reads NestJS controllers, including object and array paths", () => {
    const src = `
@Controller({ path: "orders", version: "1" })
export class OrdersController {
  @Get(["", "all"]) findAll() {}
  @Delete(":id") remove() {}
  @All("*") any() {}
}
@Controller()
export class RootController {
  @Get("health") health() {}
}
`;
    expect(summary(parseSource(src).targets)).toEqual([
      "3:route:GET /orders",
      "4:route:DELETE /orders/:id",
      "5:route:ALL /orders/*",
      "9:route:GET /health",
    ]);
  });

  it("supports routing-controllers @Method and namespace imports", () => {
    const src = `
@rc.Controller("/x")
class X {
  @Method("patch", "/y") y() {}
  @rc.Get("/z") z() {}
}
`;
    expect(summary(parseSource(src).targets)).toEqual(["3:route:PATCH /x/y", "4:route:GET /x/z"]);
  });

  it("treats methods of plain classes as method targets", () => {
    const src = `
@Service()
export class TicketService {
  async assign(id: string) {}
  static create() {}
  get count() { return 1; }
  #secret() {}
  declare abstractish: () => void;
}
`;
    const { hasControllers, targets } = parseSource(src);
    expect(hasControllers).toBe(false);
    expect(summary(targets)).toEqual(["3:method:TicketService.assign"]);
  });

  it("skips RegExp routes", () => {
    const src = `
@JsonController("/a")
class A { @Get(/^\\/b/) b() {} }
`;
    expect(summary(parseSource(src).targets)).toEqual(["2:method:A.b"]);
  });

  it("records the method name position", () => {
    const src = `@JsonController("/a")\nclass A {\n  @Get("/b")\n  async bee() {}\n}\n`;
    const [t] = parseSource(src).targets;
    expect(t.name).toEqual({ line: 3, start: 8, end: 11 });
  });
});

describe("joinPaths", () => {
  it.each([
    [["", "", ""], "/"],
    [["/api", "/tickets/", "/:id"], "/api/tickets/:id"],
    [["api", "tickets", ""], "/api/tickets"],
    [["/", "//a//", "b"], "/a/b"],
  ])("%j → %s", (parts, expected) => {
    expect(joinPaths(...parts)).toBe(expected);
  });
});
