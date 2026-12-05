module Shop
  module Helpers
    def price(item)
      tax(item) + fee
    end
  end
end
