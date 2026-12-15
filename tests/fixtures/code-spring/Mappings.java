package demo;

import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping(produces = "application/json")
class Items {
  @GetMapping("/items/{id}")
  String get(String id) { return ""; }
}

@RestController
@RequestMapping("/api")
class Api {
  @GetMapping(produces = "application/json")
  String list() { return ""; }

  @PostMapping(/* none */)
  String create() { return ""; }

  @RequestMapping(method = RequestMethod.PUT)
  String put() { return ""; }

  @PatchMapping(value = Paths.ONE)
  String patch() { return ""; }

  @DeleteMapping(Paths.ONE)
  String delete() { return ""; }
}

@RestController
@RequestMapping(path = Paths.ROOT, produces = "application/json")
class Hidden {
  @GetMapping("/hidden")
  String get() { return ""; }
}

@RestController
@RequestMapping({"/v1/orders", "/v2/orders"})
class Orders {
  @GetMapping({"/", "/home", "/"})
  String home() { return ""; }

  @PostMapping(value = {"/a", /* b */ "/b"})
  String post() { return ""; }

  @PutMapping(path = {"/c", Paths.D})
  String put() { return ""; }

  @DeleteMapping({})
  String delete() { return ""; }
}

@RestController
@RequestMapping(value = {"/shop", "/store"})
class Shop {
  @GetMapping(produces = "text/html")
  String page() { return ""; }
}

@RestController
@RequestMapping("/cm")
class Commented {
  @GetMapping(/* paths */ {"/a", "/b"})
  String a() { return ""; }

  @PostMapping(/* one */ "/c")
  String c() { return ""; }
}
