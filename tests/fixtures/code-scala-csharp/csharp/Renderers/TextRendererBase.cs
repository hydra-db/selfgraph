namespace Shop.Renderers;

public abstract class TextRendererBase : RendererBase
{
}

public abstract class TextRendererBase<T> : TextRendererBase where T : TextRendererBase<T>
{
    public T Write(string content) => (T)this;
}
