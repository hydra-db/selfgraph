module Shop
  def self.audit(message)
    message
  end

  class Cart
    include Helpers

    def total(items)
      raise ArgumentError, "none" if empty?
      audit("total")
      items.sum { |item| price(item) }
    end

    def empty?
      false
    end
  end

  class Order
    def run
      Shop::Cart.new.total([])
    end

    def raise(error, message)
      message
    end
  end

  module Tools
    def go
      run
    end
  end
end
