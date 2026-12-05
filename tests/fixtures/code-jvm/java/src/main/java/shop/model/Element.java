package shop.model;

public class Element extends Node {
  public Element attr(String key, String value) { return this; }

  public Settings settings() { return new Settings(); }

  public static class Settings {
    public Settings charset(String name) { return this; }
  }
}
