#include "store/api.h"
#include "store/util.h"

using store::Table;

int run() {
  Table* table = new Table();
  table->Add(store::TableName("a"));
  table->Size();
  return Clamp(table->Count());
}
