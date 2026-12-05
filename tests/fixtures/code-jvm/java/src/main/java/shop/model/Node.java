package shop.model;

public class Node {
  public String attr(String key) { return key; }

  public Node attr(String key, String value) { return this; }

  public Node text(String value) { return this; }

  public Node text(int size) { return this; }
}
